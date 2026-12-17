import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { DeliveryMaterial, DeliveryVersion, PreviewStatus } from '@agent-devdesk/contracts'
import { api, json } from '../../shared/api/client'
import { copy, date } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'

function Material({ base, item, label }: { base: string; item: DeliveryMaterial; label?: string }) {
  const [result, setResult] = useState<{ url: string; text?: string } | { error: string }>()
  const source = base + encodeURIComponent(item.id)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    void api.evidence(source, controller.signal).then(async blob => {
      const text = blob.type.startsWith('text/plain') ? await blob.text() : undefined
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setResult({ url, text })
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ error: copy.materialError })
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [source])
  const name = item.kind === 'screenshot' ? 'screenshot.png' : item.path.split('/').at(-1)
  return <div className="delivery-material">
    <span>{label && label + ' · '}{item.kind === 'screenshot' ? item.title : item.path} · <code>{item.codeSha.slice(0, 8)}</code></span>
    {!result ? <Loading /> : 'error' in result ? <ErrorBox error={result.error} /> : <>
      {result.text !== undefined && <pre>{result.text}</pre>}
      {item.mimeType.startsWith('image/') && <img className="evidence-image" alt={item.title} src={result.url} />}
      {item.mimeType.startsWith('video/') && <video className="evidence-image" aria-label={item.title} controls src={result.url} />}
      <a href={result.url} download={name}>{copy.materialDownload} · {Math.ceil(item.size / 1024)} KB</a>
    </>}
  </div>
}

function Instance({ taskId, instanceId, verifiedAt }: { taskId: string; instanceId: string; verifiedAt: string }) {
  const path = '/api/tasks/' + taskId + '/preview'
  const status = useQuery({ queryKey: [path, instanceId], queryFn: ({ signal }) => json<PreviewStatus>(path, { signal }), refetchInterval: 5000 })
  return <div>{copy.instanceCheckedAt} · {date(verifiedAt)} · {status.data
    ? status.data.instanceId === instanceId && status.data.state === 'running' ? copy.runtimeActive : copy.runtimeEnded
    : copy.unavailable}</div>
}

export function DeliveryDetails({ version, checkId }: { version: DeliveryVersion; checkId: string }) {
  const [opened, setOpened] = useState<string>()
  const base = '/api/tasks/' + version.taskId + '/reviews/' + checkId + '/materials/'
  return <section className="delivery-details">
    <p>{version.summary}</p>
    <p><strong>{copy.evidenceUse}</strong>　{version.usage}</p>
    {version.limitations.length > 0 && <p><strong>{copy.evidenceLimits}</strong>　{version.limitations.join('\n')}</p>}
    {version.unverified.length > 0 && <p><strong>{copy.evidencePending}</strong>　{version.unverified.join('\n')}</p>}
    {version.evidence.map(item => <details key={item.id} open={opened === item.id} onToggle={event => {
      const expanded = event.currentTarget.open
      setOpened(old => expanded ? item.id : old === item.id ? undefined : old)
    }}>
      <summary>{copy.evidenceKinds[item.kind]} · {item.title}</summary>
      {opened === item.id && <>
        <p>{item.description}</p>
        {item.kind === 'comparison' && <div className="delivery-comparison">
          <Material base={base} item={item.before} label={copy.materialBefore} />
          <Material base={base} item={item.after} label={copy.materialAfter} />
        </div>}
        {'digest' in item && <Material base={base} item={item} />}
        {item.kind === 'run' && <Instance taskId={version.taskId} instanceId={item.instanceId} verifiedAt={item.verifiedAt} />}
        {'checkRef' in item && <code>{item.checkRef}</code>}
      </>}
    </details>)}
  </section>
}
