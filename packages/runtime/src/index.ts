// The recommended authoring surface. See docs/choosing-apis.md for which API to use when.
// Adapter-building and specialized APIs live in `effectweb/advanced`;
// test helpers live in `effectweb/testing`.

// Views and rendering
export { view, list, observe, mount, type View, type Mounted } from './dom.js';
export { makeMount } from './render.js';
export type { JSX } from './jsx.js';
export {
  Portal,
  composeMounts,
  domBinding,
  domMount,
  type DomMount,
  type DomMountInput,
  type DomLifetime,
  type DomMeasurement,
  type PortalProps,
} from './mount.js';
export { available, resourceError } from './result.js';
export { errorBoundary } from './boundary.js';

// Row identity for list(...)
export { collection, entities, sequence, type Rows, type Collection } from './collection.js';

// Component state
export {
  component,
  controllerView,
  type ComponentOwner,
  type FieldsPatch,
  type ViewController,
  type ControllerLifetime,
  type ControllerHost,
  viewWindow,
  type ControllerModel,
} from './component.js';

// Controllers and programs
export {
  modelOwner,
  ownerController,
  type ModelOwner,
  type ModelFields,
  type DisposableOwner,
  type OwnedRun,
  type Ownable,
  type RunPolicy,
} from './owner.js';
export {
  program,
  type RunKey,
  type Command,
  type Program,
  type ProgramEvent,
  type RunningProgram,
  type Send,
  type Transition,
} from './program.js';

// Sources
export { mapSource, clock, type Source } from './source.js';
export { atomSource } from './atom.js';

export { byKey, type Subscription, type Subscriptions } from './subscriptions.js';
