// DSH loads one classic script. Keep the source readable without a bundler dependency.
import { readFileSync, writeFileSync } from 'node:fs'

const entry = new URL('../client/entry.js', import.meta.url)
const output = new URL('../client.js', import.meta.url)
const read = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const directive = /^( *)\/\/ @include ([\w./-]+)(?: as (\w+))?$/gm
const body = read(entry).replace(directive, (_, indent, file, name) => {
  const source = read(new URL(file, entry)).trimEnd()
  if (name) {
    const css = source.replace(/\\|`|\$\{/g, match => '\\' + match)
    return indent + 'const ' + name + ' = `\n' + css + '\n`\n'
  }
  return source.replace(/^(?=.)/gm, indent) + '\n'
})
const bundle = '// Generated from client/entry.js by npm run build:client. Edit client/ instead.\n' + body
if (process.argv.includes('--check')) {
  if (read(output) !== bundle) throw new Error('Run npm run build:client and commit the updated client.js')
} else {
  writeFileSync(output, bundle)
}
