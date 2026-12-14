export function patchModel<Model extends object>(
  model: Model,
  patch: Partial<NoInfer<Model>>,
  merge?: (model: Model, patch: Partial<NoInfer<Model>>) => Model,
): Model {
  let changed = false;
  for (const key in patch) {
    if (
      Object.hasOwn(patch, key) &&
      (!Object.hasOwn(model, key) ||
        !Object.is(
          (model as Record<string, unknown>)[key],
          (patch as Record<string, unknown>)[key],
        ))
    ) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    const symbols = Object.getOwnPropertySymbols(patch);
    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i]!;
      if (
        Object.prototype.propertyIsEnumerable.call(patch, sym) &&
        (!Object.hasOwn(model, sym) ||
          !Object.is(
            (model as Record<symbol, unknown>)[sym],
            (patch as Record<symbol, unknown>)[sym],
          ))
      ) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return model;
  return merge ? merge(model, { ...patch }) : { ...model, ...patch };
}
