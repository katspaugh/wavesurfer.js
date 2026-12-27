/**
 * Merge options with their defaults. Unlike with `Object.assign({}, defaults, options)`, an option
 * that is passed as `undefined`, e.g. from an optional prop of a component, gets its default too.
 */
export function withDefaults<Defaults extends object, Options extends object>(
  defaults: Defaults,
  options?: Options,
): Options & Defaults {
  const merged = Object.assign({}, defaults, options) as Options & Defaults
  for (const key of Object.keys(defaults) as (keyof Defaults)[]) {
    if (merged[key] === undefined) Object.assign(merged, { [key]: defaults[key] })
  }
  return merged
}
