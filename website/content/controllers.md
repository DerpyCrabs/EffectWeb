A controller holds the state and actions for a feature, such as a document editor or a chat. Use one when several views share state, or when the logic is big enough that you want it outside the view.

A controller is a plain function. It creates a `modelOwner`, which stores the state, and returns the methods views may call.

## Write a controller

```tsx check
import { Effect } from 'effect';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { modelOwner } from 'effectweb';

declare const documents: { save: (text: string) => Effect.Effect<number, Error> }; // @hide

export function documentController() {
  const owner = modelOwner({ text: '', saved: AsyncResult.initial<number, Error>() });

  return {
    source: owner.source,
    edit: (text: string) => owner.patch({ text }),
    save: (text: string) => owner.task('saved', documents.save(text), 'drop'),
    lifetime: owner,
  };
}
```

- `owner.patch` publishes new fields. Views reading `owner.source` update.
- `owner.task('saved', effect, 'drop')` starts the save and publishes its [status](/docs/tasks/#show-the-status-of-work) into `model.saved`: waiting while it runs, then the value or the error. The [policy](/docs/tasks/#policies) `drop` ignores a second save while one is running. Use `owner.run` for work whose progress nothing shows.
- `lifetime: owner` identifies the resource that owns cleanup. A placement calls its `dispose()` on removal and waits for `close()` during awaited teardown. Outside a placement, close the lifetime when the feature ends.
- A lifetime only releases; it does not collect other resources. To tie a resource to the controller, give it to the owner with `owner.own(resource)`, for example `owner.own(dialog.lifetime)` for a base-ui handle. The owner then releases it with everything else.

In a view, read `model.saved.waiting` and `resourceError(model.saved)`.

## Create a controller from a view

`controllerView` takes the object above, creates it when the view appears, passes it new props, and disposes it when the view goes away. Its methods reach the view as `model.actions`. For a top-level feature, [mount](/docs/services/) the resulting view with `{}` as its props.

```tsx check
import { controllerView, modelOwner, view } from 'effectweb';

function chatController(props: { readonly chatId: string }) {
  const owner = modelOwner({ chatId: props.chatId, draft: '' });
  return {
    source: owner.source,
    edit: (draft: string) => owner.patch({ draft }),
    receive: (next: { readonly chatId: string }) => owner.patch({ chatId: next.chatId }),
    lifetime: owner,
  };
}

export const Chat = controllerView(
  { identity: (props) => props.chatId, controller: chatController },
  view((model) => (
    <input value={model.draft} onInput={(event) => model.actions.edit(event.currentTarget.value)} />
  )),
);
```

`identity` creates a fresh controller when `chatId` changes (arrays and tuples such as `[props.kind, props.id]` are compared element by element). `receive` is optional. A `modelOwner(...)` created synchronously inside the controller factory automatically inherits the mount's Effect runtime and `onError` handler unless overridden. `lifetime` is what the placement releases: the owner, or any object with `dispose` and an optional awaited `close`. Use `beforeDispose` for a controller-specific hook that runs before the lifetime is released. Everything else the controller returns, including a method named `dispose`, reaches the view as `model.actions` (returning an action name that conflicts with `Model['actions']` is a type error). A `controllerView` with no props defaults to `Record<string, never>`. To declare the view separately, type it with `ControllerModel<typeof chatController>`.

## The model owner

| Method                        | What it does                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `read()`                      | The current state.                                                                            |
| `patch(fields)`               | Publish new values for some fields.                                                           |
| `edit(key, fn)`               | Publish `fn(current)` for one field.                                                          |
| `run(key, effect, policy)`    | Start work and return a handle to that run. See [Async work](/docs/tasks/#run-work-in-a-key). |
| `task(field, effect, policy)` | `run`, publishing the work's `AsyncResult` in `model[field]`.                                 |
| `cancel(key)`                 | Stop the work in a key.                                                                       |
| `awaitIdle(key?)`             | An Effect that waits until work finishes.                                                     |
| `own(resource)`               | Release a cache, subscription or cleanup function with the owner.                             |
| `dispose()`, `close()`        | Stop all work. `close()` is an Effect that waits for cleanup.                                 |

For an owner created with `modelOwner({ props, ...state })`, return `{ ...ownerController(owner), save }` to forward new props and expose the owner’s source and lifetime. Supply a custom `receive` when changing props requires additional work.

Inside an Effect scope, `Effect.acquireRelease(Effect.sync(() => modelOwner(initial)), (owner) => owner.close())` creates an owner that closes with the scope. `close()` never fails; cleanup errors go to the `onDefect` option.

A controller with no state of its own, such as one that combines other sources, uses `modelOwner({})` for its resources and work.

## Keep frequent updates small

`patch` shallow-copies the model when a field changes. Keep a large, mostly unchanged payload under its own field instead of spreading thousands of fields into the model. Retain unchanged objects and arrays: copying every row for a pointer move increases allocation, downstream rendering, and development snapshot-freezing work. Production skips freezing, but still pays for the copies.

Select a stable branch before doing expensive work. Create these sources once in the controller, outside the view:

```ts check
import { mapSource, modelOwner } from 'effectweb';

type File = { readonly name: string };
export function fileController(files: readonly File[]) {
  const owner = modelOwner({ files, pointerX: 0 });
  const fileSource = mapSource(owner.source, (model) => model.files);
  const sortedFiles = mapSource(fileSource, (items) =>
    [...items].sort((a, b) => a.name.localeCompare(b.name)),
  );
  return {
    source: sortedFiles,
    move: (pointerX: number) => owner.patch({ pointerX }),
    lifetime: owner,
  };
}
```

Here a pointer update checks the branch identity but does not sort again. Putting the sort directly in the root selector would sort on every root publication, even if an equality function later suppressed the result. Returning `{ files: model.files }` or a copied array from the first selector also defeats its default `Object.is` comparison.

Each selector still checks its input on root publications. For independently changing windows or editors, use owners scoped to those features so unrelated updates do not reach every subscriber. Avoid subscribing an expensive view to the whole workspace when it only needs one window. Keyed lists preserve row identity; they do not make expensive render callbacks or broad captured inputs free.

## Observe an Effect Atom

An application whose data layer is written with `effect/reactivity` keeps its `Atom`s and `AtomRegistry`. `atomSource(registry, atom)` is a source over one atom: views `observe` it, controllers select from it with `mapSource`, and the atom stays mounted while something is subscribed. Writes still go through the registry (`registry.set`, `registry.update`), so the atom remains the single owner of that state.

```ts check
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { atomSource, mapSource } from 'effectweb';

const registry = AtomRegistry.make();
const todos = Atom.make<readonly { readonly id: string; readonly done: boolean }[]>([]);
export const openTodos = mapSource(atomSource(registry, todos), (rows) =>
  rows.filter((row) => !row.done),
);
export const complete = (id: string) =>
  registry.update(todos, (rows) =>
    rows.map((row) => (row.id === id ? { ...row, done: true } : row)),
  );
```

## Controllers in several documents

A controller factory receives `host` as its second argument. `host.document` is the document
containing that placement, including an iframe or another application window. Use `viewWindow(host)` for window-specific subscriptions. A DOM binding can call
`viewWindow(element)` to obtain the same window. Asynchronous callbacks retain the captured host; opening or closing another view
does not change it. Release subscriptions through the controller lifetime.

DOM bindings obtain the same ownership through `element.ownerDocument`. Default portals
mount into the body of their placement's document. Sharing a view definition or a model
between documents does not share their DOM nodes or focus.
