// Only read static declarations in the sibling, shipped client. Deployment and
// the Worker don't import, evaluate, or bundle the Three.js runtime.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import ts from 'typescript'
const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(resolve(root, file), 'utf8')
const { arts, effects, bodies, elements, placement, limits } = JSON.parse(read('../magic/resources/engine.json'))
const schema = JSON.parse(read('src/design.json'))
assert.deepEqual(schema, JSON.parse(read('../magic/resources/design.json')), 'Worker and Three.js disagree on the design schema')
const p = schema.properties.g.items.properties
const source = name => ts.createSourceFile(name, read('../magic/src/' + name), ts.ScriptTarget.Latest)
const rules = source('rules.ts'), engine = source('engine.ts'), signs = source('expressions.ts')
function table(file, name, indexedBy) {
  const matches = []
  function visit(n) {
    if (ts.isVariableDeclaration(n) && n.name.getText(file) === name && n.initializer) {
      let obj = n.initializer
      if (indexedBy) {
        if (!ts.isElementAccessExpression(obj) || obj.argumentExpression.getText(file) !== indexedBy) return
        obj = obj.expression
      }
      while (ts.isParenthesizedExpression(obj) || ts.isAsExpression(obj)) obj = obj.expression
      if (ts.isObjectLiteralExpression(obj)) matches.push(obj)
    }
    ts.forEachChild(n, visit)
  }
  visit(file)
  assert.equal(matches.length, 1, 'Expected one static table: ' + name)
  return Object.fromEntries(matches[0].properties.map(entry => {
    assert(ts.isPropertyAssignment(entry) && ts.isIdentifier(entry.name) && ts.isStringLiteral(entry.initializer))
    return [entry.name.text, entry.initializer.text]
  }))
}
function stringListFor(needle) {
  const lists = []
  function visit(n) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'includes' && n.arguments[0]?.getText(engine) === needle &&
        ts.isArrayLiteralExpression(n.expression.expression)) {
      lists.push(n.expression.expression.elements.map(v => { assert(ts.isStringLiteral(v)); return v.text }))
    }
    ts.forEachChild(n, visit)
  }
  visit(engine)
  assert.equal(lists.length, 1, 'Expected one runtime rule for ' + needle)
  return lists[0]
}
const artIds = p.a.anyOf.find(n => n.properties.art).properties.art.enum
const catalog = {
  arts: Object.fromEntries(artIds.map(id => [id, arts[id].effects])),
  artSeconds: Object.fromEntries(artIds.map(id => [id, arts[id].duration])),
  residues: table(rules, 'pools'),
  damagingPools: stringListFor('res'),
  primaryOnly: stringListFor('element'),
  elementHit: table(engine, 'status', 'element'),
  wallHit: table(engine, 'op', 'el'),
  triggers: table(rules, 'triggers'),
  effectLabels: Object.fromEntries(p.x.items.anyOf[0].enum.map(code => [code, effects[code].label])),
  bodyLabels: Object.fromEntries(Object.entries(bodies).map(([id, body]) => [id, body.label])),
  artLabels: Object.fromEntries(artIds.map(id => [id, arts[id].label])),
  summons: table(engine, 'fauna'),
  buffs: table(engine, 'forms'),
  gestures: table(signs, 'gestures'),
  elements,
}
assert.deepEqual(placement, JSON.parse(read('src/placement.json')))
assert.equal(limits.actions, schema.properties.g.maxItems)
assert.deepEqual(Object.keys(catalog.residues).sort(), [...p.res.enum].sort())
assert.deepEqual(Object.keys(catalog.triggers).sort(), [...p.cue.enum].sort())
for (const list of Object.values(catalog.arts)) assert(Array.isArray(list))
for (const code of [...Object.values(catalog.arts).flat(), ...Object.values(catalog.residues),
  ...Object.values(catalog.elementHit), ...Object.values(catalog.wallHit)]) assert(catalog.effectLabels[code], code)
const content = JSON.stringify(catalog, null, 2) + '\n'
const path = 'src/implicit.json'
if (process.argv.includes('--check')) assert.equal(read(path), content, 'Run node tools/sync-effects.mjs')
else writeFileSync(resolve(root, path), content)
