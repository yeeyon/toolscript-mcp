// Test reporter for scripts/verify.mjs: one JSON line for each finished test, with the fields that the judge reads.
export default async function* reporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue
    const { name, nesting, skip, todo } = event.data
    yield JSON.stringify({
      type: event.type,
      name,
      nesting,
      skip: skip !== undefined && skip !== false,
      todo: todo !== undefined && todo !== false,
    }) + '\n'
  }
}
