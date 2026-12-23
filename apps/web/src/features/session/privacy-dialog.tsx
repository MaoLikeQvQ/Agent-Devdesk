import type { PrivacyAnalysis, PrivacyPreview, PrivacyScope } from '@agent-devdesk/contracts'
import { Button, Checkbox, TextArea } from '@radix-ui/themes'
import { Check, Copy, FileUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Modal } from '../../shared/ui/ui'
import { privacyFile, privacyRequest, previewSource, selectedMask, textLimit, type TextSource } from './privacy-preview'
import { privacyCopy as t } from './privacy-zh-CN'
import './privacy.css'

type Step = 'read' | 'preview' | 'analyze' | 'restore'
type Props = { scope: PrivacyScope; initial: string; onClose: () => void }

export function PrivacyDialog({ scope, initial, onClose }: Props) {
  const [text, setText] = useState(initial)
  const [source, setSource] = useState<TextSource>('chat')
  const [terms, setTerms] = useState('')
  const [manualMasks, setManualMasks] = useState<string[]>([])
  const copyField = useRef<HTMLTextAreaElement>(null)
  const [preview, setPreview] = useState<PrivacyPreview>()
  const [analysis, setAnalysis] = useState<PrivacyAnalysis>()
  const [restored, setRestored] = useState<string>()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<Step>()
  const fileInput = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | null>(null)
  const decision = useRef<string | undefined>(undefined)
  const localOnlyTerms = terms.split(/\r?\n/).map(term => term.trim()).filter(Boolean)
  const validation = text.length > textLimit ? t.tooLong :
    localOnlyTerms.length > 20 || localOnlyTerms.some(term => term.length > 120) ? t.termHint : ''
  const automaticEnv = !validation && previewSource(text) === 'env'
  const env = source === 'env' || automaticEnv

  function discard() {
    request.current?.abort()
    request.current = null
    const decisionId = decision.current
    decision.current = undefined
    if (decisionId) void privacyRequest('cancel', { scope, decisionId }, AbortSignal.timeout(5000)).catch(() => {})
  }

  // The parent remounts this dialog on session changes. Nothing enters draft storage or the query cache.
  useEffect(() => discard, [])

  function edit(message = '') {
    discard()
    setPending(undefined)
    setError(message)
    setManualMasks([])
    setPreview(undefined)
    setAnalysis(undefined)
    setRestored(undefined)
    setCopied(false)
  }

  async function run(step: Step, file?: File, masks?: string[]) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    const timer = window.setTimeout(() => controller.abort(), step === 'analyze' || step === 'preview' ? 90000 : 15000)
    setPending(step)
    setError('')
    try {
      if (step === 'read' && file) {
        const data = await privacyFile(file)
        signal.throwIfAborted()
        setText(data.text)
        setSource(data.source)
      } else if (step === 'preview') {
        if (decision.current) {
          await privacyRequest('cancel', { scope, decisionId: decision.current }, signal)
          signal.throwIfAborted()
          decision.current = undefined
        }
        const data = await privacyRequest('preview', {
          scope, text, source: env ? 'env' : source, localOnlyTerms, manualMasks: masks,
        }, signal)
        signal.throwIfAborted()
        decision.current = data.decisionId
        setCopied(false)
        setManualMasks(masks ?? [])
        setPreview(data)
      } else if (decision.current) {
        const input = { scope, decisionId: decision.current }
        if (step === 'analyze') {
          const data = await privacyRequest('analyze', input, signal)
          signal.throwIfAborted()
          if (!data.canRestore) decision.current = undefined
          setAnalysis(data)
        } else {
          const data = await privacyRequest('restore', input, signal)
          signal.throwIfAborted()
          decision.current = undefined
          setRestored(data.text)
        }
      }
    } catch (cause) {
      if (request.current !== controller) return
      const message = signal.aborted ? t.timeout : step === 'read' ? t.invalidFile :
        cause instanceof ApiError ? cause.message : t.failed
      if (step === 'restore') setError(message)
      else edit(message)
    } finally {
      clearTimeout(timer)
      if (request.current === controller) {
        request.current = null
        setPending(undefined)
      }
    }
  }

  function hideSelection() {
    const field = copyField.current
    if (!field || !preview?.safeText || request.current) return
    const literal = selectedMask(preview.safeText, field.selectionStart, field.selectionEnd)
    if (!literal || !text.includes(literal) || manualMasks.includes(literal)) return setError(t.invalidSelection)
    if (manualMasks.length >= 20) return setError(t.maskLimit)
    void run('preview', undefined, [...manualMasks, literal])
  }

  async function copyPreview() {
    if (!preview?.safeText) return
    try {
      await navigator.clipboard.writeText(preview.safeText)
      setCopied(true)
    } catch {
      setError(copy.copyFailed)
    }
  }

  const counts = Object.entries(preview?.counts ?? {}).map(([kind, count]) => (t.types[kind] ?? kind) + ' × ' + count)
  const blocked = preview?.action === 'block'
  return <Modal title={t.title} className="privacy-dialog" onClose={onClose}>
    <div className="form-stack">
      <p>{t.hint}</p>
      {!preview ? <>
        <div className="privacy-row">
          <strong>{t.source}</strong>
          <input hidden type="file" ref={fileInput} onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void run('read', file)
          }} />
          <Button type="button" size="1" variant="soft" disabled={!!pending} onClick={() => fileInput.current?.click()}>
            <FileUp size={14} />{text ? t.replace : t.load}
          </Button>
        </div>
        <TextArea rows={8} autoFocus spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
          aria-label={t.source} value={text} disabled={!!pending} placeholder={t.paste}
          onChange={e => { setText(e.target.value); setError('') }} />
        <label className="privacy-env">
          <Checkbox checked={env} disabled={!!pending || automaticEnv}
            onCheckedChange={checked => setSource(checked ? 'env' : 'chat')} />
          {t.env}
        </label>
        <label className="form-field"><span>{t.terms}</span>
          <TextArea rows={2} autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
            disabled={!!pending} value={terms} placeholder={t.termHint} onChange={event => setTerms(event.target.value)} />
        </label>
      </> : <>
        {counts.length > 0 && <p role="status">{counts.join(' · ')}</p>}
        {blocked ? <ErrorBox error={t.reasons[preview.reasonCode ?? ''] ?? t.blocked} /> :
          analysis ? <>
            <strong>{restored === undefined ? t.result : t.restored}</strong>
            <pre tabIndex={0}>{restored ?? analysis.text}</pre>
            {analysis.canRestore && restored === undefined && <p>{t.limited}</p>}
          </> : <>
            <div className="privacy-row">
              <strong>{t.safeText}</strong>
              <Button type="button" size="1" variant="soft" disabled={!!pending} onClick={copyPreview}>
                {copied ? <Check size={14} /> : <Copy size={14} />}{copied ? copy.copied : t.copy}
              </Button>
            </div>
            {preview.action === 'allow' && <p>{t.unchanged}</p>}
            <TextArea ref={copyField} className="privacy-copy" readOnly rows={5} value={preview.safeText}
              aria-label={t.safeText} spellCheck={false} autoCorrect="off" autoComplete="off" />
            <div className="privacy-row">
              <p>{t.selectionHint}</p>
              <Button type="button" size="1" variant="outline" disabled={!!pending} onClick={hideSelection}>{t.hide}</Button>
            </div>
            {preview.target ? <>
              <p><strong>{t.destination}</strong>　{preview.target}</p>
              <p>{t.single}</p>
            </> : <p>{t.unsupported}</p>}
          </>}
      </>}
      <ErrorBox error={validation || error} />
    </div>
    <div className="dialog-actions">
      {pending ? <>
        <span role="status">{pending === 'analyze' ? t.sending : pending === 'preview' ? t.checkingEntities : t.checking}</span>
        <Button type="button" variant="outline" onClick={() => edit(pending === 'analyze' ? t.stopped : '')}>{t.canceled}</Button>
      </> : !preview ?
        <Button type="button" disabled={!text.trim() || !!validation} onClick={() => void run('preview')}>{t.preview}</Button> : <>
          <Button type="button" variant="outline" onClick={() => edit()}>{t.edit}</Button>
          {!analysis && !blocked && preview.target && preview.decisionId && preview.safeText &&
            <Button type="button" onClick={() => void run('analyze')}>{t.analyze}</Button>}
          {analysis?.canRestore && restored === undefined &&
            <Button type="button" onClick={() => void run('restore')}>{t.restore}</Button>}
        </>}
    </div>
  </Modal>
}
