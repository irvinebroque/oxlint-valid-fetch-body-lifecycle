export function propertyName(node) {
  const key = node.property ?? node.key;
  if (key?.type === 'Identifier' && !node.computed) {
    return key.name;
  }
  return key?.type === 'Literal' ? key.value : undefined;
}
