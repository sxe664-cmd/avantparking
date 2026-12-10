export function responseShape(...samples: unknown[]): string[] {
  const paths = new Map<string, Set<string>>();

  function visit(path: string, value: unknown) {
    const type = value === undefined ? 'no-content'
      : value === null ? 'null'
      : Array.isArray(value) ? 'array'
      : typeof value;
    const types = paths.get(path) ?? new Set<string>();
    types.add(type);
    paths.set(path, types);

    if (Array.isArray(value)) {
      if (value.length) visit(path === '$' ? '[]' : `${path}[]`, value[0]);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        visit(path === '$' ? key : `${path}.${key}`, child);
      }
    }
  }

  for (const sample of samples) visit('$', sample);
  return [...paths].map(([path, types]) => {
    const alternatives = [...types].filter(type => type !== 'null').sort();
    if (types.has('null')) alternatives.push('null');
    return `${path}: ${alternatives.join('|')}`;
  }).sort();
}
