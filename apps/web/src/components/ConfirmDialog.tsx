import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { Icon } from './Icon'
import { Sheet } from './Sheet'
import './ConfirmDialog.css'

// ---------------------------------------------------------------------------
// Request queue (framework-free, exported for tests)

export interface ConfirmOptions {
  title: string
  /** Brief consequence. */
  message?: string
  /** Specific verb, e.g. «Eliminar proyecto». */
  confirmLabel: string
  cancelLabel?: string
  /** Irreversible removal: red action and initial focus on Cancelar. */
  destructive?: boolean
}

export interface AlertOptions {
  title: string
  message?: string
  /** Defaults to «Entendido». */
  confirmLabel?: string
  /** Failure notice: error tone. */
  tone?: 'error'
}

export interface PromptOptions {
  title: string
  message?: string
  /** Visible field label. */
  label: string
  defaultValue?: string
  placeholder?: string
  confirmLabel: string
  cancelLabel?: string
  inputType?: 'text' | 'email' | 'url' | 'number'
  /** Return an error message to block confirmation, or null to accept. */
  validate?: (value: string) => string | null
}

export type DialogRequest =
  | { id: number; kind: 'confirm'; options: ConfirmOptions; settled: boolean; resolve: (v: boolean) => void }
  | { id: number; kind: 'alert'; options: AlertOptions; settled: boolean; resolve: (v: void) => void }
  | { id: number; kind: 'prompt'; options: PromptOptions; settled: boolean; resolve: (v: string | null) => void }

type Result<K extends DialogRequest['kind']> = K extends 'confirm' ? boolean : K extends 'prompt' ? string | null : void

let seq = 0
let queue: DialogRequest[] = []
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

function enqueue<R>(make: (id: number, resolve: (v: R) => void) => DialogRequest): Promise<R> {
  return new Promise<R>((resolve) => {
    queue = [...queue, make(++seq, resolve)]
    emit()
  })
}

/** Ask for a decision. Resolves true on confirm, false on cancel/Escape/back. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return enqueue<boolean>((id, resolve) => ({ id, kind: 'confirm', options, settled: false, resolve }))
}

/** Inform. Resolves once dismissed. */
export function alertDialog(options: AlertOptions): Promise<void> {
  return enqueue<void>((id, resolve) => ({ id, kind: 'alert', options, settled: false, resolve }))
}

/** Ask for text. Resolves with the text (possibly empty) on confirm, null on cancel. */
export function promptDialog(options: PromptOptions): Promise<string | null> {
  return enqueue<string | null>((id, resolve) => ({ id, kind: 'prompt', options, settled: false, resolve }))
}

/** The request being shown (head of the queue), or null. */
export function currentDialog(): DialogRequest | null {
  return queue[0] ?? null
}

/** Number of queued requests (shown one included). */
export function pendingDialogs(): number {
  return queue.length
}

export function subscribeDialogs(l: () => void): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** The value a dismissal (Escape, back, ×, backdrop) yields for each kind. */
export function cancelValue(kind: DialogRequest['kind']): boolean | null | undefined {
  return kind === 'confirm' ? false : kind === 'prompt' ? null : undefined
}

/** Resolve a request exactly once and advance the queue. Later calls are ignored. */
export function settleDialog<K extends DialogRequest['kind']>(id: number, result: Result<K>): boolean {
  const req = queue.find((r) => r.id === id)
  if (!req || req.settled) return false
  req.settled = true
  queue = queue.filter((r) => r !== req)
  ;(req.resolve as (v: unknown) => void)(result)
  emit()
  return true
}

/** Cancel a request with its kind's dismissal value. */
export function dismissDialog(id: number): boolean {
  const req = queue.find((r) => r.id === id)
  if (!req) return false
  return settleDialog(id, cancelValue(req.kind) as never)
}

// ---------------------------------------------------------------------------
// Host

/**
 * Mount once. Shows queued requests one at a time in a modal Sheet; the Sheet restores
 * focus to the opener. Swaps content in place when another request is waiting.
 */
export function ConfirmDialogHost() {
  const head = useSyncExternalStore(subscribeDialogs, currentDialog, currentDialog)
  const [shown, setShown] = useState<DialogRequest | null>(null)
  /** Waiting for the sheet's own `close` before showing the next request. */
  const closing = useRef(false)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (closing.current) return
    if (shown && shown.settled) {
      if (head) setShown(head)
      else {
        closing.current = true
        setShown(null)
      }
    } else if (!shown && head) setShown(head)
  }, [head, shown, tick])

  const onSheetClose = () => {
    // A dismissal (Escape, back, ×, backdrop) of the visible request cancels it.
    if (shown && !shown.settled) dismissDialog(shown.id)
    closing.current = false
    setShown(null)
    setTick((t) => t + 1)
  }

  const title = shown?.options.title ?? ''
  return (
    <Sheet open={!!shown} onClose={onSheetClose} title={title} className="cw-confirm">
      {shown && <DialogBody key={shown.id} req={shown} />}
    </Sheet>
  )
}

/**
 * Leading icon badge of a dialog: red only for irreversible removal and failures, copper for
 * questions and prompts, sage for plain notices (DESIGN.md colour roles).
 */
export function dialogBadge(kind: 'confirm' | 'alert' | 'prompt', opts: { destructive?: boolean; tone?: 'error' }): { icon: string; tone: 'error' | 'primary' | 'secondary' } {
  if (kind === 'confirm') return opts.destructive ? { icon: 'delete_forever', tone: 'error' } : { icon: 'help', tone: 'primary' }
  if (kind === 'prompt') return { icon: 'edit', tone: 'primary' }
  return opts.tone === 'error' ? { icon: 'error', tone: 'error' } : { icon: 'info', tone: 'secondary' }
}

function DialogBody({ req }: { req: DialogRequest }) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  const msgId = useId()
  const errId = useId()
  const [text, setText] = useState(req.kind === 'prompt' ? (req.options.defaultValue ?? '') : '')
  const [error, setError] = useState<string | null>(null)

  // Initial focus: Cancelar for destructive confirms, the field for prompts, else the action.
  // This child effect runs before the Sheet's showModal() (whose focusing steps would pick
  // the × button), so focus again on the next frame.
  useEffect(() => {
    const focus = () => {
      const target =
        req.kind === 'prompt' ? inputRef.current : req.kind === 'confirm' && req.options.destructive ? cancelRef.current : confirmRef.current
      target?.focus()
      if (req.kind === 'prompt') inputRef.current?.select()
    }
    focus()
    const frame = requestAnimationFrame(focus)
    return () => cancelAnimationFrame(frame)
  }, [req])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (req.kind === 'confirm') settleDialog<'confirm'>(req.id, true)
    else if (req.kind === 'alert') settleDialog<'alert'>(req.id, undefined)
    else {
      const problem = req.options.validate?.(text) ?? null
      if (problem) {
        setError(problem)
        inputRef.current?.focus()
        return
      }
      settleDialog<'prompt'>(req.id, text)
    }
  }

  const o = req.options
  const destructive = req.kind === 'confirm' && req.options.destructive
  const errorTone = req.kind === 'alert' && req.options.tone === 'error'
  const badge = dialogBadge(req.kind, { destructive, tone: errorTone ? 'error' : undefined })
  const confirmText = req.kind === 'alert' ? (req.options.confirmLabel ?? 'Entendido') : req.options.confirmLabel
  const cancelText = req.kind === 'alert' ? null : (req.options.cancelLabel ?? 'Cancelar')

  return (
    // Declared clean: a dismissal here is a cancel, never a guarded draft.
    <form className="cw-confirm__body" data-dirty="false" onSubmit={submit} noValidate>
      {o.message && (
        <div className="cw-confirm__lead">
          <span className="cw-confirm__badge" data-tone={badge.tone} aria-hidden="true">
            <Icon name={badge.icon} size={22} />
          </span>
          <p id={msgId} className="cw-confirm__message" data-tone={errorTone ? 'error' : undefined}>
            {o.message}
          </p>
        </div>
      )}
      {req.kind === 'prompt' && (
        <div className="field">
          <label htmlFor={fieldId} className="field-label">
            {req.options.label}
          </label>
          <input
            ref={inputRef}
            id={fieldId}
            className="input"
            type={req.options.inputType ?? 'text'}
            value={text}
            placeholder={req.options.placeholder}
            autoComplete="off"
            data-draft="false"
            aria-invalid={error ? true : undefined}
            aria-describedby={[o.message ? msgId : '', error ? errId : ''].filter(Boolean).join(' ') || undefined}
            onChange={(e) => {
              setText(e.target.value)
              if (error) setError(null)
            }}
          />
          {error && (
            <p id={errId} className="field-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      <div className="cw-confirm__actions">
        {cancelText && (
          <button ref={cancelRef} type="button" className="cw-button btn-outline" onClick={() => dismissDialog(req.id)}>
            {cancelText}
          </button>
        )}
        <button ref={confirmRef} type="submit" className={`cw-button${destructive ? ' btn-danger' : ''}`}>
          {destructive && <Icon name="delete" size={20} />}
          {confirmText}
        </button>
      </div>
    </form>
  )
}
