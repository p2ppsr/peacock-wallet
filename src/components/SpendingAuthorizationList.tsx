import { requestSpendingLimit } from '../spendingLimitRequest'
import { visitAppName } from '../paperTradeOrigin'
import { currentFeeDecision, PermissionFeeCancelled, verifySavedLimit } from '../permissionFeeConsent';
import {
  Dialog, DialogTitle, DialogContent, DialogContentText,
  DialogActions, Button, Typography, LinearProgress,
  Box, CircularProgress,
  TextField
} from '@mui/material';
import { FC, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { WalletContext } from '../WalletContext';
import { PermissionToken } from '@bsv/wallet-toolbox-client';
// NOTE: rely on the same exchange-rate provider used by AmountDisplay
import { ExchangeRateContext } from './AmountDisplay/ExchangeRateContextProvider';
import { guardAmountPaste, exactSats, limitUnit, reviewLimit, validSats, type AmountDraft } from '../utils/walletAmount'
import AppLogo from './AppLogo';
import { permissionActionColors } from './Theme'

type Props = {
  app: string;
  onEmptyList?: () => void;
};

const noop = () => {}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export const SpendingAuthorizationList: FC<Props> = ({
  app,
  onEmptyList = noop,
}) => {
  const { managers, spendingRequests, settings, activeProfile, environment } = useContext(WalletContext);
  const rates = useContext(ExchangeRateContext);
  const perPaymentOnly = visitAppName(app)

  // --------------------------------------------------------------------------
  //   STATE
  // --------------------------------------------------------------------------
  const [readError, setReadError] = useState('')
  const generation = useRef(0)
  const [authorization, setAuthorization] = useState<PermissionToken | null>(null);
  const [currentSpending, setCurrentSpending] = useState(0);
  const [authorizedAmount, setAuthorizedAmount] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState<{ revoke?: boolean; list?: boolean; create?: boolean; renewLimit?: boolean }>({ list: true });
  const [draft, setDraft] = useState<AmountDraft | null>(null)
  const test = environment?.chain === 'ttn'
  const cacheKey = JSON.stringify([app, environment?.chain, activeProfile?.id, activeProfile?.identityKey])
  const unit = limitUnit(String(settings?.currency ?? ''), rates, test)
  const scope = JSON.stringify([cacheKey, unit.key])
  const review = draft ? reviewLimit(draft, { ...unit, key: scope }, authorization?.authorizedAmount) : undefined
  const submitting = useRef<{ scope: object; amount?: number } | null>(null)
  const manager = managers.permissionsManager
  const current = useRef<{ manager: typeof manager; key: string } | null>(null)
  useLayoutEffect(() => {
    const selected = { manager, key: scope }
    current.current = selected
    if (draft && draft.key !== scope && draft.key) {
      setDraft({ key: '', text: '' })
    }
    return () => {
      current.current = null
      const operation = submitting.current
      const pending = currentFeeDecision()
      if (operation?.scope === selected && pending && pending.manager === manager &&
        (pending.origin === app || (operation.amount !== undefined && pending.amount === operation.amount))) pending.decide(false)
      if (submitting.current === operation) submitting.current = null
    }
  }, [scope, manager, app])
  const prevRqRef = useRef<number>(spendingRequests.length);

  const refreshDebounceRef = useRef<number | null>(null)
  const verifyRefreshRunIdRef = useRef(0)
  const lastAuthSignatureRef = useRef<string>('')
  // --------------------------------------------------------------------------
  //   HELPERS
  // --------------------------------------------------------------------------
  const signatureFromAuth = useCallback((auth: PermissionToken | null, spent: number) => {
    if (!auth) return `none.${spent}`
    return `${auth.txid}.${auth.outputIndex}.${auth.expiry ?? ''}.${auth.authorizedAmount ?? ''}.${spent}`
  }, [])

  const refreshAuthorizations = useCallback(async (selected = current.current) => {
    const stillCurrent = () => selected !== null && current.current === selected &&
      selected.manager === manager && selected.key === scope
    // Delayed work keeps its original app and wallet. It cannot borrow a new
    // generation after a different spending limit becomes visible.
    if (!manager || !stillCurrent()) return
    const id = ++generation.current
    try {
      const rows = await manager.listSpendingAuthorizations({ originator: app })
      if (id !== generation.current || !stillCurrent()) return
      if (rows.length > 1) {
        setReadError('There are multiple limits for this app. Refresh before making changes.')
        return
      }
      const auth = rows[0] ?? null
      const spent = auth && !perPaymentOnly ? await manager.querySpentSince(auth) : 0
      if (id !== generation.current || !stillCurrent()) return
      if ((auth && !validSats(auth.authorizedAmount)) || !Number.isSafeInteger(spent)) {
        throw new Error('Unable to verify the spending limit.')
      }
      setReadError('')
      setAuthorization(auth)
      setCurrentSpending(spent)
      setAuthorizedAmount(auth?.authorizedAmount ?? 0)
      lastAuthSignatureRef.current = signatureFromAuth(auth, spent)
      if (!auth && !submitting.current) onEmptyList()
    } catch {
      if (id === generation.current && stillCurrent()) setReadError('We couldn’t check this app’s spending limit.')
    } finally {
      if (id === generation.current && stillCurrent()) setBusy(b => ({ ...b, list: false }))
    }
  }, [app, manager, scope, onEmptyList, signatureFromAuth, perPaymentOnly])

  const refreshAuthorizationsVerified = useCallback(async (o?: {
    minAttempts?: number
    requireChange?: boolean
    expectedDifferentFrom?: string
  }) => {
    const minAttempts = typeof o?.minAttempts === 'number' ? Math.max(1, o.minAttempts) : 2
    const requireChange = !!o?.requireChange
    const expectedDifferentFrom = typeof o?.expectedDifferentFrom === 'string' ? o.expectedDifferentFrom : ''

    const selected = current.current
    const stillCurrent = () => selected !== null && current.current === selected &&
      selected.manager === manager && selected.key === scope
    if (!stillCurrent()) return
    const runId = ++verifyRefreshRunIdRef.current
    const delays = [0, 150, 350, 750, 1500, 3000, 6000]
    let prevSig: string | null = null
    let sawChange = !requireChange

    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (runId !== verifyRefreshRunIdRef.current || !stillCurrent()) return
      const delay = delays[attempt]
      if (delay) await sleep(delay)
      if (runId !== verifyRefreshRunIdRef.current || !stillCurrent()) return

      try {
        await refreshAuthorizations(selected)
        if (runId !== verifyRefreshRunIdRef.current || !stillCurrent()) return

        const sig = lastAuthSignatureRef.current
        if (!sawChange && sig !== expectedDifferentFrom) {
          sawChange = true
        }

        if (!sawChange) {
          prevSig = sig
          continue
        }

        if (attempt + 1 < minAttempts) {
          prevSig = sig
          continue
        }

        if (prevSig !== null && sig === prevSig) {
          return
        }
        prevSig = sig
      } catch (err) {
        console.error('verified spending refresh failed:', err)
        return
      }
    }
  }, [manager, scope, refreshAuthorizations])

  // --------------------------------------------------------------------------
  //   MUTATIONS
  // --------------------------------------------------------------------------
  const readBackLimit = async (amount: number, stillCurrent: () => boolean) => {
    for (const delay of [0, 300, 1000, 2500]) {
      if (!stillCurrent()) return false
      if (delay) await sleep(delay)
      if (!stillCurrent()) return false
      const saved = await verifySavedLimit(manager, app, amount)
      if (!stillCurrent()) return false
      if (saved) return true
    }
    return false
  };

  const submitLimit = async () => {
    if (perPaymentOnly || submitting.current || !review?.sats || !manager) return
    const amount = review.sats
    const selected = current.current
    const stillCurrent = () => selected !== null && current.current === selected &&
      selected.manager === manager && selected.key === scope
    const lowering = review.lower
    const changed = 'Your saved limit changed. Check it before trying again.'
    let removed = false
    const operation = { scope: selected, amount }
    submitting.current = operation
    setBusy(b => ({ ...b, create: !authorization, renewLimit: !!authorization }))
    try {
      const previous = await manager.listSpendingAuthorizations({ originator: app })
      if (!stillCurrent()) return
      const same = authorization
        ? previous.length === 1 && previous[0].txid === authorization.txid &&
          previous[0].outputIndex === authorization.outputIndex && previous[0].authorizedAmount === authorizedAmount
        : previous.length === 0
      if (!same) {
        toast.warning(changed)
        setDraft(null)
        return
      }
      if (lowering && authorization) {
        await manager.revokePermission(authorization)
        if (!stillCurrent()) return
        const remaining = await manager.listSpendingAuthorizations({ originator: app })
        if (!stillCurrent()) return
        if (remaining.length) {
          toast.warning('Check the current limit before setting another one.')
          return
        }
        removed = true
        if (!stillCurrent()) {
          toast.warning('The old limit was removed. Review the new limit before saving.')
          return
        }
      }
      await requestSpendingLimit(manager, app, amount, authorization && !lowering ? 'increase' : 'create')
      if (!stillCurrent()) return
      const saved = await readBackLimit(amount, stillCurrent)
      if (!stillCurrent()) return
      if (!saved) toast.warning('The new limit could not be confirmed. Check Manage App before trying again.')
      setDraft(null)
      if (saved) window.dispatchEvent(new CustomEvent('spending-authorization-changed', { detail: { op: 'grant', originator: app } }))
    } catch (error) {
      if (!stillCurrent()) return
      const cancelled = error instanceof PermissionFeeCancelled || (error as { code?: string })?.code === 'ERR_PERMISSION_DENIED'
      if (cancelled && removed) toast.warning('The old limit was removed. No new limit was set.')
      if (!cancelled) toast.warning('Couldn’t confirm the limit. Check Manage App before trying again.')
    } finally {
      if (submitting.current === operation) submitting.current = null
      if (stillCurrent()) {
        setBusy(b => ({ ...b, create: false, renewLimit: false }))
        await refreshAuthorizations()
      }
    }
  }

  const handleConfirmRevoke = async () => {
    if (!authorization || !manager || submitting.current) return
    const selected = current.current
    const stillCurrent = () => selected !== null && current.current === selected &&
      selected.manager === manager && selected.key === scope
    if (!stillCurrent()) return
    const operation = { scope: selected }
    submitting.current = operation
    setBusy(b => ({ ...b, revoke: true }))
    try {
      await manager.revokePermission(authorization)
      if (!stillCurrent()) return
      setDialogOpen(false)
      await refreshAuthorizations(selected)
      if (!stillCurrent()) return
      const revoked = [{ txid: authorization.txid, outputIndex: authorization.outputIndex }]
      window.dispatchEvent(new CustomEvent('spending-authorization-changed', { detail: { op: 'revoke', originator: app, revoked } }))
    } catch (e: unknown) {
      if (stillCurrent() && !(e instanceof PermissionFeeCancelled)) toast.warning('Couldn’t confirm the change. Check Manage App before trying again.')
    } finally {
      if (submitting.current === operation) submitting.current = null
      if (stillCurrent()) setBusy(b => ({ ...b, revoke: false }))
    }
  };

  // --------------------------------------------------------------------------
  //   EFFECTS
  // --------------------------------------------------------------------------
  useLayoutEffect(() => {
    setBusy({ list: true })
    setDraft(null)
    setDialogOpen(false)
    void refreshAuthorizations()
    return () => { generation.current += 1 }
  }, [manager, scope, refreshAuthorizations])

  // Refresh once when the queue transitions from non-empty → empty.
  useEffect(() => {
    const finished = prevRqRef.current > 0 && spendingRequests.length === 0
    prevRqRef.current = spendingRequests.length
    if (!finished) return undefined
    const timer = window.setTimeout(() => { void refreshAuthorizations() }, 500)
    return () => window.clearTimeout(timer)
  }, [spendingRequests, refreshAuthorizations])

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<any>).detail || {}
      const detailOriginator = typeof detail.originator === 'string'
        ? detail.originator.replace(/^https?:\/\//, '')
        : undefined
      const norm = app.replace(/^https?:\/\//, '')
      if (detailOriginator && detailOriginator !== norm) return

      if (refreshDebounceRef.current) {
        window.clearTimeout(refreshDebounceRef.current)
      }

      refreshDebounceRef.current = window.setTimeout(() => {
        const op = typeof detail.op === 'string' ? detail.op : ''
        const requireChange = op === 'grant' || op === 'revoke' || op === 'grant-group'
        const minAttempts = requireChange ? 2 : 1
        const expectedDifferentFrom = requireChange ? lastAuthSignatureRef.current : ''
        void refreshAuthorizationsVerified({ minAttempts, requireChange, expectedDifferentFrom })
      }, 150)
    }

    window.addEventListener('spending-authorization-changed', handler as EventListener)
    return () => {
      window.removeEventListener('spending-authorization-changed', handler as EventListener)
      verifyRefreshRunIdRef.current += 1
      if (refreshDebounceRef.current) {
        window.clearTimeout(refreshDebounceRef.current)
        refreshDebounceRef.current = null
      }
    }
  }, [app, cacheKey, refreshAuthorizationsVerified])

  // --------------------------------------------------------------------------
  //   RENDER
  // --------------------------------------------------------------------------
  if (busy.list) {
    return (
      <Box textAlign="center" pt={6}>
        <Box p={3} display="flex" justifyContent="center" alignItems="center"><AppLogo rotate size={50} /></Box>
        <Typography variant="body1" sx={{ mt: 2 }}>Loading spending authorizations…</Typography>
      </Box>
    );
  }

  if (readError) {
    return <Box role="alert" sx={permissionActionColors}>
      <Typography>{readError}</Typography>
      <Button variant="outlined" sx={{ mt: 1, minHeight: 44 }} onClick={() => {
        setBusy({ list: true })
        void refreshAuthorizations()
      }}>Refresh</Button>
    </Box>
  }

  if (perPaymentOnly && !authorization) {
    return <Typography role="status">Monthly limits aren’t available for {perPaymentOnly}.</Typography>
  }

  const editor = perPaymentOnly ? null : (
    <Box sx={{ ...permissionActionColors, width: '100%', maxWidth: 460, mx: 'auto', mt: 2, textAlign: 'left', overflowWrap: 'anywhere' }}>
      <TextField
        fullWidth
        type="text"
        label={`Monthly limit (${unit.label})`}
        value={review?.text ?? ''}
        onPaste={guardAmountPaste(scope, setDraft)}
        onChange={event => setDraft({ text: event.target.value, key: scope })}
        inputProps={{ inputMode: unit.numeric ? 'numeric' : 'decimal' }}
        disabled={busy.create || busy.renewLimit || busy.revoke}
        error={!!review?.error}
        helperText={review?.error || (review?.sats ? `Up to ${exactSats(review.sats, test)} each month without asking again.` : undefined)}
      />
      {review?.lower && (
        <Typography variant="body2" role="status" sx={{ my: 1 }}>
          Lowering the limit removes the old one first. Each step may cost a fee. If you stop after removal, this app must ask before spending.
        </Typography>
      )}
      {review?.sats && (
        <Button fullWidth variant="contained" sx={{ mt: 1, minHeight: 44 }}
          onClick={submitLimit} disabled={busy.create || busy.renewLimit || busy.revoke}>
          {busy.create ? 'Saving…' : 'Submit'}
        </Button>
      )}
    </Box>
  )

  return (
    <>
      {/* revoke-confirmation dialog */}
      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)}>
        <DialogTitle>{perPaymentOnly ? 'Revoke old limit?' : 'Revoke authorization?'}</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {perPaymentOnly
              ? `This removes the old limit. You’ll still approve each ${perPaymentOnly} payment separately.`
              : 'You can re-authorise spending the next time you use this app.'}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDialogOpen(false)} disabled={busy.revoke}>Cancel</Button>
          <Button onClick={handleConfirmRevoke} disabled={busy.revoke}>
            {busy.revoke ? (<><CircularProgress size={16} sx={{ mr: 1 }} />Revoking…</>) : 'Revoke'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* authorised state ---------------------------------------------------- */}
      {(authorization || busy.renewLimit) ? (
        <Box>
          {busy.renewLimit ? (
            <Box textAlign="center" pt={6}>
              <Box p={3} display="flex" justifyContent="center" alignItems="center"><AppLogo rotate size={50} /></Box>
              <Typography variant="body1" sx={{ mt: 2 }}>Updating spending authorization…</Typography>
            </Box>
          ) : (
            <>
              <Typography component="h2" variant="h6" sx={{ overflowWrap: 'anywhere' }} gutterBottom>
                {perPaymentOnly ? 'Old monthly limit' : 'Monthly spending limit'} · {exactSats(authorization.authorizedAmount, test)}
              </Typography>

              {perPaymentOnly ? (
                <Typography>Peacock won’t use this limit to approve payments.</Typography>
              ) : (
                <>
                  <Box mb={3}>{editor}</Box>
                  <Box>
                    <Typography variant="body1" gutterBottom>Current spending</Typography>
                    <LinearProgress
                      aria-label="Monthly spending"
                      variant="determinate"
                      value={Math.min(Math.max(currentSpending, 0) / authorization.authorizedAmount * 100, 100)}
                      sx={{ height: 8, borderRadius: 4, mb: 1 }}
                    />
                    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                      {exactSats(Math.abs(currentSpending), test)} {currentSpending < 0 ? 'in net credits' : 'spent'}
                    </Typography>
                  </Box>
                </>
              )}

              <Box mt={3} textAlign="center">
                <Button
                  variant="outlined"
                  color="error"
                  onClick={() => setDialogOpen(true)}
                  size="small"
                >
                  Revoke
                </Button>
              </Box>
            </>
          )}
        </Box>
      ) : (
        /* unauthorised state -------------------------------------------------- */
        <Box textAlign="center" pt={6}>
          <Typography variant="body1" gutterBottom>This app must ask each time unless you set a monthly limit.</Typography>
          {editor}
        </Box>
      )}
    </>
  );
};

export default SpendingAuthorizationList;
