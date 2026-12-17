import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Store } from '../storage/store.js'

// One SDK transcript per Main conversation or approved TaskLead goal. Workers,
// proposals and read-only questions have their own disposable session identity.
export function actorSession(store: Store, data: string, owner: string, actor: string) {
  const sessionDir = join(data, 'sessions', owner, actor)
  const key = owner + '/' + actor
  const row = store.db.prepare("SELECT body FROM records WHERE kind='actorSession' AND id=? AND owner=?")
    .get(key, owner) as { body: string } | undefined
  const saved = row && JSON.parse(row.body)
  const name: unknown = saved?.file
  const file = typeof name === 'string' && basename(name) === name && name.endsWith('.jsonl') ? join(sessionDir, name) : undefined
  const resumeSessionFile = file && existsSync(file) && realpathSync(file) === join(realpathSync(sessionDir), basename(file)) ? file : undefined
  return {
    sessionDir, resumeSessionFile,
    lastMessageId: resumeSessionFile && typeof saved?.lastMessageId === 'string' ? saved.lastMessageId as string : undefined,
    acknowledge(lastMessageId: string) {
      store.db.prepare("UPDATE records SET body = json_set(body, '$.lastMessageId', ?) WHERE kind='actorSession' AND id=? AND owner=?")
        .run(lastMessageId, key, owner)
    },
    onSessionFile(path: string) {
      if (realpathSync(sessionDir) !== realpathSync(dirname(path)) || !path.endsWith('.jsonl')) {
        throw new Error('会话文件不属于当前角色目录')
      }
      store.db.prepare("INSERT OR REPLACE INTO records VALUES ('actorSession', ?, ?, ?)")
        .run(key, owner, JSON.stringify({ file: basename(path), lastMessageId: resumeSessionFile === path ? saved.lastMessageId : undefined }))
    },
  }
}
