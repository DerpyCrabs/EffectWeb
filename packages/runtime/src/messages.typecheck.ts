import { Schema, Stream } from 'effect';
import { messages } from './advanced.js';
import { byKey, program } from './index.js';

const Msg = messages({ Reset: {}, Added: { amount: Schema.Number } });
const added: typeof Msg.Type = Msg.create.Added({ amount: 1 });
Msg.match(added, { Reset: () => 0, Added: ({ amount }) => amount });
Msg.create.Reset();
// @ts-expect-error A payload is required.
Msg.create.Added();
// @ts-expect-error A constructor accepts only the case's fields.
Msg.create.Added({ amount: 'one' });
// @ts-expect-error Unknown tag.
void Msg.create.Next;
program<number, typeof Msg.Type>({
  initial: 0,
  update: (model) => ({ model }),
  // @ts-expect-error A subscription must emit application messages.
  subscriptions: () => byKey([{ key: 'wrong', stream: Stream.make(123) }]),
});

// @ts-expect-error Empty messages take no payload.
Msg.create.Reset({ amount: 1 });

program<number, typeof Msg.Type>({
  initial: 0,
  update: (model) => ({ model }),
  subscriptions: () =>
    byKey([
      { key: 'reset', stream: Stream.make(Msg.create.Reset()) },
      { key: 'add', stream: Stream.make(added) },
    ]),
});
