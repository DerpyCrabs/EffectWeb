import * as Schema from 'effect/Schema';

/**
 * Define a message union once. The result is a regular Effect Schema with checked constructors
 * under `create`, including zero-argument constructors for messages with no required fields.
 */
export function messages<const Fields extends Record<string, Schema.Struct.Fields>>(
  fields: Fields,
) {
  const schema = Schema.TaggedUnion(fields);
  type Cases = typeof schema.cases;
  type Payload<K extends keyof Cases> = Omit<Cases[K]['~type.make.in'], '_tag'>;
  type Constructors = {
    readonly [K in keyof Cases]: (
      ...args: keyof Payload<K> extends never
        ? []
        : {} extends Payload<K>
          ? [fields?: Payload<K>]
          : [fields: Payload<K>]
    ) => Cases[K]['Type'];
  };
  const create = Object.fromEntries(
    Object.keys(schema.cases).map((tag) => [
      tag,
      (values: object = {}) =>
        schema.cases[tag as keyof Cases].make({
          ...values,
          _tag: tag,
        } as Cases[keyof Cases]['~type.make.in']),
    ]),
  );
  return Object.assign(schema, { create: create as unknown as Constructors });
}
