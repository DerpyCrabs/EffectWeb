import * as Arbitrary from 'effect/Arbitrary';
import * as Effect from 'effect/Effect';
import type * as Schema from 'effect/Schema';
import { testHost, type TestHost, type TestProgram } from './test-host.js';

/** A generated step is a message by default. Supply a driver for user actions and settlements. */
export type StorySteps<Model, Message, Step> = {
  readonly steps: Schema.Schema<Step> | Arbitrary.Arbitrary<Step>;
  readonly invariant: (model: Model, host: TestHost<Model, Message>) => boolean;
  readonly maxSteps?: number;
} & ([Step] extends [Message]
  ? { readonly drive?: (host: TestHost<Model, Message>, step: Step) => void }
  : { readonly drive: (host: TestHost<Model, Message>, step: Step) => void });

/**
 * Generate and shrink sequences in fresh controlled hosts. Checks the initial state and each
 * settled step. Pass a falsification's replay token back in options to repeat it.
 */
export function checkStory<Model, Message, R, Step>(
  definition: TestProgram<Model, Message, R>,
  story: StorySteps<Model, Message, Step>,
  options?: Arbitrary.CheckOptions,
) {
  const step = Arbitrary.isArbitrary(story.steps) ? story.steps : Arbitrary.schema(story.steps);
  return Arbitrary.checkEffect(
    Arbitrary.array(step, { maxLength: story.maxSteps ?? 40 }),
    (steps) =>
      Effect.acquireUseRelease(
        Effect.try(() => testHost(definition)),
        (host) =>
          Effect.try(() => {
            if (!story.invariant(host.model(), host)) return false;
            for (const action of steps) {
              if (story.drive) story.drive(host, action);
              else host.send(action as unknown as Message);
              host.settle();
              if (!story.invariant(host.model(), host)) return false;
            }
            return true;
          }),
        (host) => host.close(),
      ),
    options,
  );
}
