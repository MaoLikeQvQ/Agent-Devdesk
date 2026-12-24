import { useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Dialog, Flex, IconButton, Select, Text, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AppWindow, Play, X } from 'lucide-react'
import type { PreviewStatus, PrototypeHistory, PrototypeVersion, Task } from '@agent-devdesk/contracts'
import { json, send } from '../../shared/api/client'
import { labels as t } from './zh-CN'
import './preview.css'

type Props = { runtime?: boolean; projectId: string; sessionId?: string; task?: Task }

type Intent = { sessionId: string; action: 'prototype' | 'start' | 'restart' | 'stop'; text: string }

function PreviewDialog({ title, children, prototype, sessionId }: {
  title: string; children: (intent?: Intent) => React.ReactNode; prototype?: boolean; sessionId?: string
}) {
  const [open, setOpen] = useState(false)
  const [intent, setIntent] = useState<Intent>()
  useEffect(() => {
    if (!sessionId) return
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<Intent>).detail
      if (detail?.sessionId !== sessionId || Boolean(prototype) !== (detail.action === 'prototype')) return
      setIntent(detail)
      setOpen(true)
    }
    window.addEventListener('preview-request', receive)
    return () => window.removeEventListener('preview-request', receive)
  }, [sessionId, prototype])
  return <Dialog.Root open={open} onOpenChange={value => { setOpen(value); if (!value) setIntent(undefined) }}>
    <Dialog.Trigger>
      <Button type="button" variant="ghost" color="gray" size="1" className="preview-trigger" aria-label={title}>
        {prototype ? <AppWindow size={14} /> : <Play size={14} />}<span>{title}</span>
      </Button>
    </Dialog.Trigger>
    <Dialog.Content maxWidth="min(92vw, 960px)" aria-describedby={undefined}>
      <Flex justify="between" align="center" mb="4">
        <Dialog.Title mb="0">{title}</Dialog.Title>
        <Dialog.Close><IconButton variant="ghost" color="gray" aria-label={t.close}><X size={18} /></IconButton></Dialog.Close>
      </Flex>
      {children(intent)}
    </Dialog.Content>
  </Dialog.Root>
}

function PreviewFrame({ url, title, revision }: { url: string; title: string; revision: number }) {
  const [allowStorage, setAllowStorage] = useState(false)
  // Only the runtime's separate loopback origin may load modules as itself.
  // Never give a frame served by the workbench both scripts and same-origin access.
  const source = new URL(url)
  const separate = source.protocol === 'http:' && source.hostname === '127.0.0.1' && !!source.port
    && source.origin !== window.location.origin && !source.username && !source.password
  if (!separate) return <Text role="alert" color="red">{t.invalidOrigin}</Text>
  const isolated = 'credentialless' in HTMLIFrameElement.prototype
  const sandbox = isolated || allowStorage ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms'
  return <>
    {!isolated && <Text as="label" size="2">
      <Checkbox mr="2" checked={allowStorage} onCheckedChange={value => setAllowStorage(value === true)} />
      {t.allowOrigin}
    </Text>}
    <iframe key={revision + sandbox} className="preview-frame" title={title} sandbox={sandbox}
      {...{ credentialless: isolated }} referrerPolicy="no-referrer" src={url} />
  </>
}

function ProcessPanel({ projectId, task, intent, runtime }: Props & { intent?: Intent }) {
  const path = '/api/' + (task ? 'tasks/' + task.id : 'projects/' + projectId) + '/preview'
  const client = useQueryClient()
  const [draft, setDraft] = useState<string>()
  const [revision, refresh] = useState(0)
  const status = useQuery({
    queryKey: [path, task?.candidateSha, task?.verificationId, task?.goalVersion, task?.revision], queryFn: ({ signal }) => json<PreviewStatus>(path, { signal }),
    refetchInterval: query => query.state.data?.state === 'starting' ? 500 : 3000,
  })
  const current = status.data?.sha === task?.candidateSha || status.data?.state === 'stopped' || status.data?.state === 'stopping' ? status.data : undefined
  const command = draft ?? current?.command ?? current?.mainCommand ?? task?.previewCommand ?? ''
  const mutation = useMutation({
    mutationFn: (action: 'start' | 'restart' | 'stop') => send<PreviewStatus>(path,
      action === 'stop' ? { action } : { action, command, sha: task?.candidateSha }),
    onSuccess: result => client.setQueryData([path, task?.candidateSha, task?.verificationId, task?.goalVersion, task?.revision], result),
    onSettled: () => client.invalidateQueries({ queryKey: [path] }),
  })
  const authorization = useMutation({
    mutationFn: (command: string | null) => send<PreviewStatus>(path + '/authorization', { command }, 'PUT'),
    onSuccess: () => client.invalidateQueries({ queryKey: [path] }),
  })
  const active = current?.state === 'running'
  const error = authorization.error?.message || mutation.error?.message || status.error?.message || current?.error
  return <Flex direction="column" gap="3">
    {intent && <Text size="2" weight="medium">{intent.text}</Text>}
    <Text as="label" size="2">{t.command}
      <TextField.Root mt="1" value={command} maxLength={2048} placeholder={t.placeholder}
        onChange={event => setDraft(event.target.value)} />
    </Text>
    <Text size="2" color="gray">{task && <>{task.candidateSha?.slice(0, 12)} · {t.isolated} </>}{t.hint}</Text>
    {!task && <Flex direction="column" gap="2" align="start">
      <Text size="2" color="gray">{t.permission}</Text>
      {current?.mainCommand && <Text size="2">{t.authorized} <code>{current.mainCommand}</code></Text>}
      <Flex gap="2">
        <Button variant="soft" disabled={!command.trim() || authorization.isPending || command.trim() === current?.mainCommand}
          onClick={() => authorization.mutate(command.trim())}>{t.authorize}</Button>
        {current?.mainCommand && <Button color="gray" variant="soft" disabled={authorization.isPending}
          onClick={() => authorization.mutate(null)}>{t.revoke}</Button>}
      </Flex>
    </Flex>}
    <Flex align="center" gap="3" wrap="wrap">
      {!runtime && intent?.action !== 'stop' && !(intent?.action === 'start' && active) &&
      <Button type="button" disabled={mutation.isPending || !command.trim() || !current || ['starting', 'stopping'].includes(current.state)}
        onClick={() => mutation.mutate(active ? 'restart' : 'start')}>{active ? t.restart : t.start}</Button>}
      {!runtime && (active || current?.state === 'starting') && <Button type="button" color="red" variant="soft"
        disabled={mutation.isPending} onClick={() => mutation.mutate('stop')}>{t.stop}</Button>}
      <Text size="2" role="status">{current ? t[current.state] : t.loading} {current?.sha?.slice(0, 12)} {current?.url}</Text>
      {current?.url && <Button type="button" variant="soft" onClick={() => refresh(value => value + 1)}>{t.refresh}</Button>}
    </Flex>
    {error && <pre className="preview-error" role="alert">{error}</pre>}
    {current?.url && <PreviewFrame key={current.url} revision={revision} url={current.url} title={task ? t.task : t.project} />}
  </Flex>
}

function Canvas({ item }: { item: PrototypeVersion }) {
  const [index, go] = useState(0)
  const [values, setValues] = useState<Record<string, string | boolean>>({})
  const page = item.pages[index]
  return <Flex direction="column" gap="3">
    <Flex justify="between" align="center">
      <Text size="2">V{item.version} · {new Date(item.createdAt).toLocaleString()}</Text>
      <Button type="button" size="1" variant="soft" onClick={() => { go(0); setValues({}) }}>{t.reset}</Button>
    </Flex>
    <Flex direction="column" gap="4" className="prototype-stage">
      <Text size="6" weight="bold">{page.title}</Text>
      {page.description && <Text color="gray">{page.description}</Text>}
      {page.fields.map((field, i) => {
        const key = index + ':' + i
        const update = (value: string | boolean) => setValues(previous => ({ ...previous, [key]: value }))
        if (field.kind === 'text') return <Text key={key}>{field.label}</Text>
        return <Text as="label" key={key} size="2">
          {field.kind === 'checkbox' && <Checkbox mr="2" checked={!!values[key]} onCheckedChange={value => update(value === true)} />}
          {field.label}
          {field.kind === 'input' && <TextField.Root mt="1" autoComplete="off" value={String(values[key] ?? '')}
            onChange={event => update(event.target.value)} />}
        </Text>
      })}
      <Flex gap="2" wrap="wrap">
        {page.actions.map((action, i) => <Button type="button" key={i} variant={i ? 'soft' : 'solid'}
          onClick={() => go(action.page)}>{action.label}</Button>)}
      </Flex>
    </Flex>
    <details className="prototype-source"><summary>{t.source}</summary><pre>{JSON.stringify(item.pages, null, 2)}</pre></details>
  </Flex>
}

function PrototypePanel({ id, initial }: { id: string; initial?: string }) {
  const path = '/api/sessions/' + id + '/prototypes'
  const client = useQueryClient()
  const [prompt, setPrompt] = useState(initial?.slice(0, 4000) ?? '')
  const [choice, choose] = useState<string>()
  const controller = useRef<AbortController | null>(null)
  const { data, error } = useQuery({ queryKey: [path], queryFn: ({ signal }) => json<PrototypeHistory>(path, { signal }) })
  const current = choice ?? data?.selected ?? data?.versions[0]?.id ?? 'new'
  const item = data?.versions.find(option => option.id === current)
  const adopted = !!item && data?.selected === current
  const change = useMutation({
    mutationFn: async (action: 'generate' | 'select') => {
      if (action === 'select') return send<PrototypeHistory>(path + '/select', { selected: adopted ? null : current })
      controller.current = new AbortController()
      return json<PrototypeHistory>(path, { method: 'POST', signal: controller.current.signal,
        body: JSON.stringify({ prompt, baseId: item?.id }) })
    },
    onSuccess: (result, action) => {
      client.setQueryData([path], result)
      if (action === 'generate') { choose(result.versions[0].id); setPrompt('') }
    },
    onSettled: () => { controller.current = null },
  })
  const generating = change.isPending && change.variables === 'generate'
  const failure = error || (change.error?.name !== 'AbortError' && change.error)
  return <Flex direction="column" gap="3">
    {data && data.versions.length > 0 && <Flex align="center" gap="3">
      <Select.Root value={current} onValueChange={choose} disabled={change.isPending}>
        <Select.Trigger aria-label={t.version} />
        <Select.Content>
          <Select.Item value="new">{t.initial}</Select.Item>
          {data.versions.map(version => <Select.Item key={version.id} value={version.id}>
            V{version.version} · {version.pages[0].title.slice(0, 26)} {data.selected === version.id && t.adopted}
          </Select.Item>)}
        </Select.Content>
      </Select.Root>
      {item && <Button type="button" disabled={change.isPending} variant="soft"
        onClick={() => change.mutate('select')}>{adopted ? t.clear : t.adopt}</Button>}
    </Flex>}
    <Text size="2" color="gray">{t.future}</Text>
    <Flex gap="3" align="center">
      <TextArea style={{ flex: 1 }} value={prompt} maxLength={4000} disabled={generating} aria-label={t.prompt}
        placeholder={t.prompt} onChange={event => setPrompt(event.target.value)} />
      <Button type="button" disabled={!data || !prompt.trim() || change.isPending}
        onClick={() => change.mutate('generate')}>{generating ? t.generating : item ? t.iterate : t.generate}</Button>
      {generating && <Button type="button" variant="soft" onClick={() => controller.current?.abort()}>{t.cancel}</Button>}
    </Flex>
    {failure && <Text color="red" role="alert">{failure.message}</Text>}
    {item && <Canvas key={item.id} item={item} />}
  </Flex>
}

function AdoptedPrototype({ context }: { context: string }) {
  try {
    const item = JSON.parse(context.slice(context.indexOf('{'))) as PrototypeVersion
    if (item.pages?.length) return <Canvas item={item} />
  } catch { /* historical context may not contain a recorded version */ }
  return <Text color="red">{t.unavailable}</Text>
}

export function PreviewControls({ projectId, sessionId, task, runtime }: Props) {
  if (task?.verification === 'non_application' || task?.workspaceMode === 'shared') return null
  return <>
    {(!task || task.status === 'ready' || task.status === 'delivered') &&
      <PreviewDialog title={task ? t.task : t.project} sessionId={task ? undefined : sessionId}>
        {intent => <ProcessPanel runtime={runtime} key={task?.candidateSha ?? projectId} projectId={projectId} task={task} intent={intent} />}
      </PreviewDialog>}
    {sessionId && !task && <PreviewDialog title={t.prototype} prototype sessionId={sessionId}>
      {intent => <PrototypePanel key={sessionId} id={sessionId} initial={intent?.text} />}
    </PreviewDialog>}
    {task?.prototypeContext && <PreviewDialog title={t.prototype} prototype>
      {() => <AdoptedPrototype context={task.prototypeContext!} />}
    </PreviewDialog>}
  </>
}
