import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FolderOpen, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { parseBrowserSteps } from './browser-steps'
import { api } from '../../shared/api/client'
import { copy, stepLabel } from '../../shared/i18n/zh-CN'
import type { BrowserStep, Task, VerificationConfig } from '../../shared/api/types'
import { Choice, ErrorBox, Field, LoadingLabel, Modal } from '../../shared/ui/ui'

export function PathInput({ path, change }: { path: string; change: (path: string) => void }) {
  const [error, setError] = useState(false)
  const pick = async () => {
    setError(false)
    try {
      const chosen = await api.pickDirectory()
      if (chosen) change(chosen)
    } catch {
      setError(true)
    }
  }
  return <>
    <div className="input-with-button">
      <TextField.Root value={path} onChange={(event) => change(event.target.value)} placeholder={copy.pathPlaceholder} required />
      {api.desktop() && <Button type="button" variant="ghost" className="button" onClick={() => void pick()}><FolderOpen size={16} />{copy.chooseFolder}</Button>}
    </div>
    {error && <span className="muted">{copy.folderError}</span>}
  </>
}

export function normalizeChecks(config: VerificationConfig, commandOnly = false): VerificationConfig {
  if (commandOnly) return { testCommand: config.testCommand?.trim() || undefined }
  return {
    previewCommand: config.previewCommand?.trim() || undefined,
    testCommand: config.testCommand?.trim() || undefined,
    browserSteps: config.browserSteps?.map((step) => ({
      ...step, selector: step.selector?.trim(), value: step.kind === 'fill' ? step.value ?? '' : step.value,
    })),
  }
}

export function VerificationFields({ value, change, commandOnly = false, onPastePending }: {
  commandOnly?: boolean
  value: VerificationConfig
  change: (value: VerificationConfig) => void
  onPastePending: (pending: boolean) => void
}) {
  const [source, setSource] = useState('')
  const [error, setError] = useState('')
  const [applied, setApplied] = useState(0)
  const steps = value.browserSteps ?? []
  const [keys, setKeys] = useState(() => steps.map(() => crypto.randomUUID()))

  function updateStep(index: number, step: BrowserStep) {
    change({ ...value, browserSteps: steps.map((old, position) => position === index ? step : old) })
  }

  return <div className="verification-fields">
    {!commandOnly && <Field label={copy.previewCommand}><TextField.Root value={value.previewCommand ?? ''} maxLength={2048} placeholder={copy.previewPlaceholder} onChange={(event) => change({ ...value, previewCommand: event.target.value })} /></Field>}
    <Field label={copy.testCommand}><TextField.Root value={value.testCommand ?? ''} maxLength={2048} placeholder={copy.testPlaceholder} onChange={(event) => change({ ...value, testCommand: event.target.value })} /></Field>
    {!commandOnly && <div className="step-editor">
      <h3>{copy.browserSteps}</h3>
      <p className="muted">{copy.browserStepHelp}</p>
      <details className="step-paste">
        <summary>{copy.pasteSteps}</summary>
        <p className="muted">{copy.pasteStepsHelp}</p>
        <TextArea rows={4} aria-label={copy.pasteSteps} value={source} spellCheck={false}
          placeholder={copy.stepsExample} onChange={event => {
            setSource(event.target.value)
            onPastePending(!!event.target.value.trim())
            setError('')
            setApplied(0)
          }} />
        <Button type="button" variant="ghost" className="button button-small" disabled={!source.trim()} onClick={() => {
          const result = parseBrowserSteps(source)
          if ('error' in result) return setError(result.error)
          change({ ...value, browserSteps: result.steps })
          setKeys(result.steps.map(() => crypto.randomUUID()))
          setApplied(result.steps.length)
          setSource('')
          setError('')
          onPastePending(false)
        }}>{copy.replaceSteps}</Button>
        <ErrorBox error={error} />
        {!!applied && <p role="status">{copy.pastedSteps(applied)}</p>}
      </details>
      {steps.map((step, index) => {
        const valueLabel = step.kind === 'goto' ? copy.stepPath : copy.stepValue
        return <div className="step-row" key={keys[index]}>
          <Choice label={copy.browserSteps} value={step.kind} options={Object.entries(stepLabel)}
            onChange={(kind) => updateStep(index, { kind: kind as BrowserStep['kind'] })} />
          {step.kind !== 'goto' && <TextField.Root aria-label={copy.stepSelector} placeholder={copy.stepSelector} required maxLength={2000}
            value={step.selector ?? ''} onChange={(event) => updateStep(index, { ...step, selector: event.target.value })} />}
          {['goto', 'fill', 'text', 'exactText'].includes(step.kind) &&
            <TextField.Root aria-label={valueLabel} placeholder={valueLabel} required={step.kind === 'text' || step.kind === 'exactText'} maxLength={8000}
              value={step.value ?? ''} onChange={(event) => updateStep(index, { ...step, value: event.target.value })} />}
          <Button type="button" variant="ghost" className="icon-button" aria-label={copy.removeStep} onClick={() => {
            change({ ...value, browserSteps: steps.filter((_, position) => position !== index) })
            setKeys(keys.filter((_, position) => position !== index))
          }}><Trash2 size={16} /></Button>
        </div>
      })}
      <Button type="button" variant="ghost" className="button button-small" disabled={steps.length >= 40} onClick={() => {
        change({ ...value, browserSteps: [...steps, { kind: 'goto' }] })
        setKeys([...keys, crypto.randomUUID()])
      }}><Plus size={15} />{copy.addStep}</Button>
    </div>}
  </div>
}

export function VerificationForm({ task, close }: { task: Task; close: () => void }) {
  const client = useQueryClient()
  const commandOnly = task.verification === 'non_application'
  const [checks, setChecks] = useState<VerificationConfig>({ testCommand: task.testCommand, previewCommand: task.previewCommand, browserSteps: task.browserSteps })
  const [pastePending, setPastePending] = useState(false)
  const [validation, setValidation] = useState('')
  const mutation = useMutation({
    mutationFn: () => api.taskConfig(task, normalizeChecks(checks, commandOnly)),
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: ['task', task.id] }), client.invalidateQueries({ queryKey: ['snapshot'] })])
      close()
    },
  })
  return <Modal title={copy.checkSetup} onClose={close}>
    <form className="form-stack" onSubmit={(event) => {
      event.preventDefault()
      if (mutation.isPending || pastePending) return
      if (commandOnly && !checks.testCommand?.trim()) return setValidation(copy.testRequired)
      if (!commandOnly && checks.browserSteps?.length && !checks.previewCommand?.trim()) {
        setValidation(copy.previewRequired)
        return
      }
      setValidation('')
      mutation.mutate()
    }}>
      <VerificationFields commandOnly={commandOnly} value={checks} change={setChecks} onPastePending={setPastePending} />
      {pastePending && <p className="muted" role="status">{copy.stepsPending}</p>}
      <ErrorBox error={mutation.error ?? validation} />
      <div className="dialog-actions">
        <Button type="button" variant="ghost" className="button" onClick={close}>{copy.cancel}</Button>
        <Button type="submit" variant="ghost" className="button button-primary" disabled={mutation.isPending || pastePending}><LoadingLabel pending={mutation.isPending}>{copy.save}</LoadingLabel></Button>
      </div>
    </form>
  </Modal>
}
