import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bundledNames, bundledSkill } from '../src/resources/skills.js'

for (const name of bundledNames) {
  for (const [file, bytes] of bundledSkill(name)) {
    const destination = join(import.meta.dirname, '../dist/skills', name, file)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, bytes, { flag: 'wx' })
  }
}

// tsup --clean can leave empty directories, which conflict with errorOnExist on rebuild.
const harness = join(import.meta.dirname, '../dist/harness')
rmSync(harness, { recursive: true, force: true })
cpSync(join(import.meta.dirname, '../src/harness'), harness, {
  recursive: true, force: false, errorOnExist: true,
})

const engineHarness = join(import.meta.dirname, '../dist/engine-harness')
rmSync(engineHarness, { recursive: true, force: true })
cpSync(join(import.meta.dirname, '../src/engine-harness'), engineHarness, { recursive: true })
for (const file of ['NOTICE-BuiltinSkills.md']) {
  cpSync(join(import.meta.dirname, '..', file), join(import.meta.dirname, '../dist', file))
}
cpSync(join(import.meta.dirname, '../src/privacy/spacy_ner.py'), join(import.meta.dirname, '../dist/spacy_ner.py'))
