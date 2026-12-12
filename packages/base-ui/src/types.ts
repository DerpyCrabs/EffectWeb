import type { JSX } from 'effectweb';
// Keep Native<'input'> etc. in emitted declarations so DOM attributes resolve against
// the consumer's lib.dom, even when it differs from the one used to build Base UI.
export type Native<Tag extends keyof JSX.IntrinsicElements> = Omit<
  JSX.IntrinsicElements[Tag],
  never
>;
