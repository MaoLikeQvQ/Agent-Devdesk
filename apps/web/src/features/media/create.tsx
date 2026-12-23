import { useRef, useState } from 'react'
import { Button, IconButton, TextArea, TextField } from '@radix-ui/themes'
import { useMutation } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Plus, Trash2, Upload, X } from 'lucide-react'
import {
  mediaAspectRatios, mediaLimits, mediaRequestSchema, mediaSizes,
  type MediaAsset, type MediaFrame, type MediaRequest, type MediaScope, type MediaSession,
} from '@agent-devdesk/contracts'
import { Choice, ErrorBox, Field } from '../../shared/ui/ui'
import { media } from './api'
import { Thumbnail } from './files'
import { mediaText as t } from './zh-CN'

interface Props {
  scope: MediaScope
  session: MediaSession
  initial?: MediaRequest
  refresh: () => void
  created: () => void
  configure: () => void
}

type Kind = MediaRequest['kind']
const tabs: [Kind, string][] = [['image', t.image], ['edit', t.reference], ['gif', t.gif]]
const options = (values: readonly string[]): [string, string][] => [['', t.auto], ...values.map((v): [string, string] => [v, v])]

function FrameEditor({ frames, assets, update }: {
  frames: MediaFrame[]; assets: MediaAsset[]; update: (frames: MediaFrame[]) => void
}) {
  function move(from: number, to: number) {
    const next = [...frames]
    next.splice(to, 0, ...next.splice(from, 1))
    update(next)
  }
  function patch(index: number, frame: MediaFrame) {
    update(frames.map((old, i) => i === index ? frame : old))
  }
  return <>
    {frames.map((frame, i) => <div key={i} className="media-frame">
      <small>{t.frame(i + 1)}</small>
      {'assetId' in frame ? <span>{assets.find(item => item.id === frame.assetId)?.name ?? t.missingAsset}</span>
        : <TextArea rows={2} value={frame.prompt} aria-label={t.frame(i + 1) + t.prompt} maxLength={mediaLimits.prompt}
          onChange={e => patch(i, { ...frame, prompt: e.target.value })} />}
      <TextField.Root type="number" min={mediaLimits.minDelay} max={mediaLimits.maxDelay} step={10}
        value={frame.durationMs || ''} aria-label={t.frame(i + 1) + t.frameDuration}
        onChange={e => patch(i, { ...frame, durationMs: Number(e.target.value) })}>
        <TextField.Slot side="right">ms</TextField.Slot>
      </TextField.Root>
      <div className="media-row">
        <IconButton type="button" size="1" variant="soft" aria-label={t.frameUp} disabled={!i}
          onClick={() => move(i, i - 1)}><ArrowUp size={14} /></IconButton>
        <IconButton type="button" size="1" variant="soft" aria-label={t.frameDown} disabled={i === frames.length - 1}
          onClick={() => move(i, i + 1)}><ArrowDown size={14} /></IconButton>
        <IconButton type="button" size="1" variant="soft" color="gray" aria-label={t.deleteFrame}
          onClick={() => update(frames.filter((_, j) => i !== j))}><X size={14} /></IconButton>
      </div>
    </div>)}
    <Button type="button" variant="soft" className="media-fit" size="1" disabled={frames.length >= mediaLimits.frames ||
      frames.filter(frame => 'prompt' in frame).length >= mediaLimits.generatedFrames}
      onClick={() => update([...frames, { prompt: '', durationMs: 400 }])}><Plus size={14} />{t.framePrompt}</Button>
  </>
}

export function CreateMedia({ scope, session, initial, refresh, created, configure }: Props) {
  const [kind, setKind] = useState<Kind>(initial?.kind ?? 'image')
  const [prompt, setPrompt] = useState(initial && 'prompt' in initial ? initial.prompt : '')
  const [assetId, select] = useState(initial?.kind === 'edit' ? initial.assetId : '')
  const [frames, setFrames] = useState<MediaFrame[]>(initial?.kind === 'gif' ? initial.frames : [])
  const [loop, setLoop] = useState(initial?.kind === 'gif' ? String(initial.loop) : '0')
  const [model, setModel] = useState(initial?.modelRef ?? session.preferredModel ?? '')
  const [size, setSize] = useState<string>(initial?.size ?? '')
  const [ratio, setRatio] = useState<string>(initial?.aspectRatio ?? '')
  const [shown, show] = useState(8)
  const [removing, setRemoving] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  const action = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSettled: refresh,
  })
  const candidates = session.models.filter(item => kind !== 'edit' || item.edit)
  const chosen = candidates.find(item => item.id === model || item.modelId === model)
    ?? (!model && candidates.length === 1 ? candidates[0] : undefined)
  const needsModel = kind !== 'gif' || frames.some(frame => 'prompt' in frame)
  const supportsSize = chosen && chosen.api !== 'openai-images'
  const maxed = kind === 'gif' && frames.length >= mediaLimits.frames
  function add(asset: MediaAsset) {
    if (kind === 'edit') select(asset.id)
    else setFrames(old => old.length < mediaLimits.frames ? [...old, { assetId: asset.id, durationMs: 400 }] : old)
  }
  function remove(asset: MediaAsset) {
    action.mutate(async () => {
      await media.remove(scope, asset.id, 'upload')
      setFrames(old => old.filter(frame => !('assetId' in frame) || frame.assetId !== asset.id))
      if (assetId === asset.id) select('')
      setRemoving(undefined)
    })
  }
  function upload(files: File[]) {
    if (!files.length) return
    action.mutate(async () => {
      if (kind === 'gif' && files.length + frames.length > mediaLimits.frames) throw new Error(t.durationHint)
      for (const file of files) add(await media.upload(scope, file))
    })
  }
  function submit() {
    action.mutate(async () => {
      const input = mediaRequestSchema.safeParse({
        kind, ...(kind === 'gif' ? { frames, loop: loop.trim() ? Number(loop) : NaN } : { prompt }),
        ...(kind === 'edit' && { assetId }), ...(needsModel && { modelRef: chosen?.id }),
        ...(needsModel && supportsSize && { size: size || undefined, aspectRatio: ratio || undefined }),
      })
      if (!input.success) throw new Error(t.invalid)
      await media.create(scope, input.data)
      created()
    })
  }
  return <div className="media-stack">
    <div className="media-row">
      {tabs.map(([id, label]) => <Button key={id} type="button" size="2" variant={kind === id ? 'solid' : 'soft'}
        aria-pressed={kind === id} disabled={action.isPending} onClick={() => { setKind(id); action.reset() }}>{label}</Button>)}
    </div>
    {kind !== 'gif' && <Field label={kind === 'edit' ? t.editPrompt : t.prompt}>
      <TextArea rows={4} value={prompt} maxLength={mediaLimits.prompt} placeholder={kind === 'edit' ? t.editPlaceholder : t.placeholder}
        onChange={e => setPrompt(e.target.value)} />
    </Field>}
    {kind !== 'image' && <>
      <div className="media-row">
        <strong>{t.assets}</strong>
        <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp" multiple={kind === 'gif'}
          onChange={e => { upload(Array.from(e.target.files ?? [])); e.target.value = '' }} />
        <Button type="button" variant="soft" size="1" disabled={action.isPending || maxed} onClick={() => input.current?.click()}>
          <Upload size={14} />{t.upload}
        </Button>
      </div>
      <small>{kind === 'gif' ? t.pickFrames : t.pickEdit}{t.fileLimit}</small>
      {!!session.assets.length && <div className="media-gallery">
        {session.assets.slice(0, shown).map(asset => <div className="media-tile" key={asset.id}>
          <button type="button" aria-label={kind === 'gif' ? t.addFrame(asset.name) : t.selectedImage(asset.name)}
            aria-pressed={kind === 'edit' && assetId === asset.id} disabled={maxed || action.isPending} title={asset.name}
            onClick={() => add(asset)}>
            <Thumbnail scope={scope} file={asset} /><span>{asset.name}</span>
          </button>
          {asset.source === 'upload' && <IconButton type="button" size="1" variant="solid" color="gray"
            aria-label={t.removeImage(asset.name)} disabled={action.isPending} onClick={() => setRemoving(asset.id)}>
            <Trash2 size={13} />
          </IconButton>}
          {removing === asset.id && <div className="media-row">
            <Button size="1" type="button" variant="soft" color="red" onClick={() => remove(asset)}>{t.confirmRemove}</Button>
            <Button size="1" type="button" variant="soft" onClick={() => setRemoving(undefined)}>{t.cancel}</Button>
          </div>}
        </div>)}
      </div>}
      {session.assets.length > shown && <Button type="button" size="1" variant="soft" className="media-fit"
        onClick={() => show(n => n + 8)}>{t.more}</Button>}
    </>}
    {kind === 'gif' && <>
      <FrameEditor frames={frames} assets={session.assets} update={setFrames} />
      <small>{t.durationHint}</small>
      <Field label={t.loop} hint={t.loopHint}><TextField.Root type="number" min={0} max={65535}
        value={loop} onChange={e => setLoop(e.target.value)} /></Field>
    </>}
    {needsModel ? <>
      {candidates.length ? <Field label={t.choose}>
        <Choice label={t.choose} value={chosen?.id ?? ''} placeholder={t.choose}
          options={candidates.map(item => [item.id, [item.name, item.modelId, new URL(item.baseUrl).host].join(' · ')])}
          onChange={setModel} />
      </Field> : <div className="media-row">
        <small>{kind === 'edit' ? t.editEmpty : t.modelEmpty}</small>
        <Button type="button" variant="soft" size="1" onClick={configure}>{t.config}</Button>
      </div>}
      {session.preferredModel && !session.models.some(item => item.id === session.preferredModel) && <small>{t.modelUnavailable}</small>}
      <div className="media-row">
        {chosen && chosen.id !== session.preferredModel && <Button type="button" size="1" variant="outline" disabled={action.isPending}
          onClick={() => action.mutate(() => media.prefer(scope, chosen.id))}>{t.pin}</Button>}
        {session.preferredModel && <>
          {chosen?.id === session.preferredModel && <small>{t.chosen}</small>}
          <Button type="button" size="1" variant="soft" color="gray" disabled={action.isPending}
            onClick={() => action.mutate(async () => { await media.prefer(scope); setModel('') })}>{t.unpin}</Button>
        </>}
      </div>
      {supportsSize && <div className="media-columns">
        <Field label={t.ratio}><Choice label={t.ratio} value={ratio} options={options(mediaAspectRatios)} onChange={setRatio} /></Field>
        <Field label={t.size}><Choice label={t.size} value={size} options={options(mediaSizes)} onChange={setSize} /></Field>
      </div>}
    </> : <small>{t.local}</small>}
    <ErrorBox error={action.error} />
    <div className="dialog-actions">
      <Button type="button" loading={action.isPending} disabled={(needsModel && !chosen) || (kind !== 'gif' && !prompt.trim())
        || (kind === 'edit' && !assetId) || (kind === 'gif' && frames.length < 2)}
        onClick={submit}>{needsModel ? t.review : t.combine}</Button>
    </div>
  </div>
}
