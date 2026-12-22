import { usePaymentReview } from '../../../hooks/usePaymentReview'
// src/routes/PeerPayRoute.tsx
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  AlertTitle,
  Autocomplete,
  Avatar,
  Box,
  Button,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Grid,
  IconButton,
  LinearProgress,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import CheckIcon from '@mui/icons-material/Check'
import { QRCodeSVG } from 'qrcode.react'
import { WalletPeerPayClient } from './paymentNotice'
import { PeerPayClient, IncomingPayment } from '@bsv/message-box-client'
import type { IdentityClient, WalletInterface } from '@bsv/sdk'
import { Wallet } from '@bsv/wallet-toolbox-client'
import { WalletContext } from '../../../WalletContext'
import { toast } from 'react-toastify'
import { CurrencyConverter } from 'amountinator'
import { useLocation, useNavigate } from 'react-router-dom'
import { ExchangeRateContext } from '../../../components/AmountDisplay/ExchangeRateContextProvider'
import AmountDisplay from '../../../components/AmountDisplay'
import { isSupportedFiatCurrency } from '../../../utils/currency'
import type { WalletChain } from '../../../config'
import { showSatoshiShopFundingModal, showSatoshiShopPendingTransactionsModal } from '../../Shop/shopModal'
import { parsePaymentAmount } from './paymentAmount'
import {
  assertPeerPayAcceptanceSucceeded,
  PEER_PAY_ACCEPTANCE_ERROR_MESSAGE
} from './peerPayAcceptance'
import {
  checkSavedPayment,
  deliverSavedPayment,
  listSavedPayments,
  SavedPaymentError,
  SavedPaymentNotSent,
  sendSavedPayment,
  type ActivePaymentWallet,
  type PeerPaymentQuote,
  type SavedPayment
} from './savedPayments'

export type PeerPayRouteProps = {
  defaultRecipient?: string
}

type PaymentFormProps = {
  walletClient: WalletInterface | null
  senderIdentity: string
  chain: WalletChain
  adminOriginator: string
  peerPay: PeerPayClient | null
  messageBoxHost: string
  onSent?: () => void
  defaultRecipient?: string
  identityClient: IdentityClient | null
}

type ResolvedIdentity = {
  identityKey: string
  name?: string
  badgeLabel?: string
  avatarURL?: string
}
type FeeReview = { quote: PeerPaymentQuote; phase: 'reviewing' | 'sending' | 'releasing' }
const FEE_REVIEW_TIMEOUT_MS = 120_000

function PaymentForm({ peerPay, messageBoxHost, onSent, defaultRecipient, identityClient, walletClient, senderIdentity, chain, adminOriginator }: PaymentFormProps) {
  const [searchValue, setSearchValue] = useState(defaultRecipient ?? '')
  const [options, setOptions] = useState<ResolvedIdentity[]>([])
  const [amount, setAmount] = useState<number>(0)
  const [amountInput, setAmountInput] = useState('')
  const [amountError, setAmountError] = useState('')
  const [selectedCurrency, setSelectedCurrency] = useState<'SATS' | 'USD' | 'GBP' | 'EUR' | 'BSV'>('SATS')
  const [sending, setSending] = useState(false)
  const [feeReview, setFeeReview] = useState<FeeReview | null>(null)
  const decideFeeReview = useRef<((allow: boolean) => void) | null>(null)
  const currencyConverter = useMemo(() => new CurrencyConverter(), [])
  const [converterReady, setConverterReady] = useState(false)
  const [rateUnavailable, setRateUnavailable] = useState(false)
  const pendingRates = useRef<Promise<boolean> | null>(null)
  const [resolvedIdentity, setResolvedIdentity] = useState<ResolvedIdentity | null>(defaultRecipient ? { identityKey: defaultRecipient } : null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [lastSent, setLastSent] = useState<{ identity: ResolvedIdentity; amount: number } | null>(null)
  const [savedRevision, setSavedRevision] = useState(0)
  const [checked, setChecked] = useState<{ id: string; message: string } | null>(null)
  const { settings } = useContext(WalletContext)
  const { isFiatPreferred, satoshisPerUSD, fiatPerUSD } = useContext(ExchangeRateContext)
  const preferredCurrency = String(settings.currency ?? '').toUpperCase()
  const prefersFiat = preferredCurrency ? isSupportedFiatCurrency(preferredCurrency) : isFiatPreferred
  const fiatRateReady = Number.isFinite(satoshisPerUSD) && satoshisPerUSD > 0 &&
    (!preferredCurrency || preferredCurrency === 'USD' || Number.isFinite(fiatPerUSD[preferredCurrency]))
  const sendingRef = useRef(false)
  const lookupGeneration = useRef(0)
  const [searchLoading, setSearchLoading] = useState(false)

  const identityKeyPattern = /^0[23][0-9a-f]{64}$/i
  const scope = useMemo(() => ({
    wallet: walletClient, sender: senderIdentity, chain, host: messageBoxHost, originator: adminOriginator
  }), [walletClient, senderIdentity, chain, messageBoxHost, adminOriginator])
  const currentScope = useRef<typeof scope | null>(null)
  useLayoutEffect(() => {
    currentScope.current = scope
    return () => { currentScope.current = null }
  }, [scope])
  const saved = useMemo(() => {
    try { return listSavedPayments(localStorage, senderIdentity, chain) }
    catch { return null }
  }, [senderIdentity, chain, savedRevision])

  const wantsRate = selectedCurrency !== 'SATS' && selectedCurrency !== 'BSV'
  useEffect(() => {
    if (chain === 'ttn' || !wantsRate || converterReady) return undefined
    let active = true
    setRateUnavailable(false)
    pendingRates.current ??= currencyConverter.initialize().then(() => true, () => false).finally(() => { pendingRates.current = null })
    void pendingRates.current.then(ready => {
      if (active) {
        setConverterReady(ready)
        setRateUnavailable(!ready)
      }
    })
    return () => { active = false }
  }, [chain, wantsRate, converterReady, currencyConverter])

  const shortKey = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value
  const formatAmount = (value: number) => `${value.toLocaleString()} ${chain === 'main' ? '' : 'test '}sat${value === 1 ? '' : 's'}`

  const convertToSats = useCallback((value: string, currency: string) => {
    setAmountInput(value)
    if (chain === 'ttn' && currency !== 'SATS') {
      setAmount(0)
      setAmountError('Enter a Terra Testnet payment in test sats.')
      return
    }
    const parsed = parsePaymentAmount(value, currency)
    setAmountError(parsed.error ?? '')
    if (parsed.error || parsed.value === 0) {
      setAmount(0)
      return
    }
    if (parsed.satoshis !== undefined) {
      setAmount(parsed.satoshis)
      return
    }
    if (!converterReady) {
      setAmount(0)
      return
    }
    try {
      const sats = Math.floor(currencyConverter.convertCurrency(parsed.value, currency, 'SATS') ?? 0)
      if (!Number.isSafeInteger(sats) || sats <= 0) {
        setAmount(0)
        setAmountError('This amount is less than one sat or exceeds the supported limit.')
        return
      }
      setAmount(sats)
    } catch (error) {
      setAmount(0)
      setAmountError((error as Error)?.message ?? 'Unable to calculate amount')
    }
  }, [chain, converterReady, currencyConverter])

  useEffect(() => {
    convertToSats(amountInput, selectedCurrency)
  }, [amountInput, selectedCurrency, convertToSats])

  const fetchIdentities = useCallback(async (query: string) => {
    const generation = ++lookupGeneration.current
    if (!identityClient) return
    const trimmed = query.trim()
    if (!trimmed || trimmed.length < 2) {
      setOptions([])
      return
    }
    setSearchLoading(true)
    try {
      const isKey = identityKeyPattern.test(trimmed)
      const results = isKey
        ? await identityClient.resolveByIdentityKey({ identityKey: trimmed })
        : await identityClient.resolveByAttributes({ attributes: { any: trimmed } })
      const mapped = (results ?? []).map((item) => ({
        identityKey: item.identityKey ?? '',
        name: item.name,
        badgeLabel: item.badgeLabel,
        avatarURL: item.avatarURL
      }))

      if (generation === lookupGeneration.current) setOptions(mapped)
    } catch (error) {
      if (generation === lookupGeneration.current) setOptions([])
    } finally {
      if (generation === lookupGeneration.current) setSearchLoading(false)
    }
  }, [identityClient])

  const handleSearchChange = useCallback((_: unknown, value: string, reason: string) => {
    if (reason === 'reset' || reason === 'selectOption') return
    lookupGeneration.current += 1
    setSearchLoading(false)
    setResolvedIdentity(previous => previous?.identityKey === value.trim() ? previous : null)
    setSearchValue(value)
    const trimmed = value.trim()

    if (!trimmed) {
      setResolvedIdentity(null)
      setOptions([])
      return
    }
    fetchIdentities(trimmed)
  }, [fetchIdentities])

  const handleSelectIdentity = useCallback((_: unknown, value: ResolvedIdentity | string | null) => {
    lookupGeneration.current += 1
    setSearchLoading(false)
    if (value === null) {
      setSearchValue('')
      setResolvedIdentity(null)
      return
    }
    if (typeof value === 'string') {
      setSearchValue(value)
      setResolvedIdentity(null)
      fetchIdentities(value)
      return
    }
    if (!value.identityKey) {
      setResolvedIdentity(null)
      return
    }
    setResolvedIdentity(value)
    setSearchValue(value.identityKey)
  }, [fetchIdentities])

  const handleRecipientKeyDown = useCallback((event: any) => {
    if (event.key === 'Backspace' && resolvedIdentity) {
      // When a resolved identity is selected, treat Backspace as a full clear
      // (same behavior as clicking the clear/X button) to avoid repeatedly
      // re-querying for the same identity and freezing the UI.
      event.preventDefault()
      setResolvedIdentity(null)
      setSearchValue('')
      setOptions([])
    }
  }, [resolvedIdentity])

  const effectiveRecipient = (resolvedIdentity?.identityKey ?? searchValue).trim().toLowerCase()
  const hasRecipient = effectiveRecipient.length > 0
  const isRecipientLikelyValid = identityKeyPattern.test(effectiveRecipient)

  const identityError = !hasRecipient
    ? null
    : isRecipientLikelyValid
      ? null
      : 'Paste a full identity key or search by name.'

  const alreadySaved = saved?.some(payment => payment.recipient === effectiveRecipient && payment.amount === amount)
  const canSend = !!walletClient && !!senderIdentity && peerPay !== null && hasRecipient &&
    isRecipientLikelyValid && amount > 0 && !sending && saved !== null && !alreadySaved

  const { confirmOpen, setConfirmOpen, beginReview, assertCurrent } = usePaymentReview({
    wallet: walletClient, client: peerPay, sender: senderIdentity, recipient: effectiveRecipient,
    chain, amount, route: 'identity', host: messageBoxHost
  }, setSendError)
  const localQuoteWallet = walletClient instanceof Wallet
  const reviewExactCost = (quote: PeerPaymentQuote) => new Promise<boolean>(resolve => {
    const finish = (allow: boolean) => {
      if (decideFeeReview.current !== finish) return
      window.clearTimeout(timer)
      decideFeeReview.current = null
      setFeeReview({ quote, phase: allow ? 'sending' : 'releasing' })
      resolve(allow)
    }
    const timer = window.setTimeout(() => {
      finish(false)
      setSendError('That payment review expired. Review the transfer again.')
    }, FEE_REVIEW_TIMEOUT_MS)
    decideFeeReview.current = finish
    setFeeReview({ quote, phase: 'reviewing' })
  })
  useEffect(() => () => decideFeeReview.current?.(false), [])
  useEffect(() => { if (!confirmOpen) decideFeeReview.current?.(false) }, [confirmOpen])
  const active = (verifyReview?: () => void): ActivePaymentWallet => {
    if (!walletClient) throw new SavedPaymentError('Open the sending wallet to continue.')
    return { ...scope, wallet: walletClient, assertCurrent: () => {
      if (currentScope.current !== scope) throw new SavedPaymentError('The sending wallet changed. Open the original wallet to continue.')
      verifyReview?.()
    } }
  }
  const reportError = (error: unknown) => {
    setSendError(error instanceof SavedPaymentError ? error.message : 'We couldn’t verify this payment. Check your saved payments before sending again.')
  }
  const performSend = async (verifyReview = assertCurrent) => {
    if (!canSend || !peerPay || !walletClient || sendingRef.current) return
    sendingRef.current = true
    try {
      setSending(true)
      setSendError(null)
      const reviewedWallet = active(verifyReview)
      if (localQuoteWallet) reviewedWallet.reviewExactCost = reviewExactCost
      await sendSavedPayment(reviewedWallet, localStorage, effectiveRecipient, amount, crypto.randomUUID())
      onSent?.()
      setLastSent({ identity: resolvedIdentity ?? { identityKey: effectiveRecipient }, amount })
      setAmountInput('')
      setAmount(0)
      setSearchValue('')
      setResolvedIdentity(null)
    } catch (error) {
      if (error instanceof SavedPaymentNotSent) {
        if (!error.cancelled) setSendError(error.message)
      } else reportError(error)
    } finally {
      sendingRef.current = false
      setSending(false)
      setFeeReview(null)
      setConfirmOpen(false)
      setSavedRevision(value => value + 1)
    }
  }
  const closeReview = () => {
    if (decideFeeReview.current) decideFeeReview.current(false)
    else if (!sending) setConfirmOpen(false)
  }
  const recover = async (payment: SavedPayment, deliver: boolean) => {
    if (sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    setSendError(null)
    setChecked(null)
    try {
      if (deliver) {
        await deliverSavedPayment(active(), localStorage, payment)
        setLastSent({ identity: { identityKey: payment.recipient }, amount: payment.amount })
        onSent?.()
      } else {
        const message = await checkSavedPayment(active(), localStorage, payment)
        setChecked({ id: payment.id, message })
      }
    } catch (error) {
      reportError(error)
    } finally {
      sendingRef.current = false
      setSending(false)
      setSavedRevision(value => value + 1)
    }
  }

  return (
    <Stack spacing={2.5}>
      {lastSent && (
        <Alert
          severity="success"
          onClose={() => setLastSent(null)}
          sx={{ borderRadius: 2 }}
        >
          <AlertTitle>Payment delivered</AlertTitle>
          {formatAmount(lastSent.amount)} to {lastSent.identity.name ?? shortKey(lastSent.identity.identityKey)}. The recipient can accept it in Receive.
        </Alert>
      )}
      {saved === null && <Alert severity="error">Saved payments could not be read. Check your wallet records before sending again.</Alert>}
      {saved && saved.length > 0 && (
        <Box component="section" aria-label="Saved payments">
          <Stack spacing={1.5}>
            <Typography variant="h6">Saved payments</Typography>
            {saved.map(payment => (
              <Alert key={payment.id} severity="warning">
                <AlertTitle>{formatAmount(payment.amount)} to {shortKey(payment.recipient)}</AlertTitle>
                <Typography variant="body2" role={checked?.id === payment.id ? 'status' : undefined}>
                  {checked?.id === payment.id ? checked.message : (
                    payment.state === 'pending'
                      ? 'Delivery is unconfirmed. Retry the saved payment to the same recipient.'
                      : 'The wallet hasn’t confirmed this payment. Check the original before sending again.'
                  )}
                </Typography>
                <Stack direction="row" flexWrap="wrap" spacing={1} sx={{ mt: 1 }}>
                  {payment.state === 'pending' && <Button disabled={sending} onClick={() => void recover(payment, true)}>Retry delivery</Button>}
                  <Button disabled={sending} onClick={() => void recover(payment, false)}>Check wallet record</Button>
                </Stack>
              </Alert>
            ))}
          </Stack>
        </Box>
      )}

      <Stack spacing={1}>
        <Typography variant="subtitle2" color="text.secondary">
          Look up by name or paste an identity key.
        </Typography>
        <Autocomplete<ResolvedIdentity, false, false, true>
          freeSolo
          fullWidth
          options={options}
          loading={searchLoading}
          value={resolvedIdentity ?? searchValue}
          inputValue={searchValue}
          onInputChange={handleSearchChange}
          onChange={handleSelectIdentity}
          isOptionEqualToValue={(option, value) => {
            if (typeof value === 'string') return option.identityKey === value
            return option.identityKey === value.identityKey
          }}
          getOptionLabel={(option) => {
            if (typeof option === 'string') return option
            return option.name || option.identityKey || ''
          }}
          renderOption={(props, option) => (
            <li {...props} key={option.identityKey}>
              <Stack direction="row" spacing={1} alignItems="center">
                <Avatar src={option.avatarURL} sx={{ width: 28, height: 28 }}>
                  {(option.name ?? option.identityKey ?? '?').slice(0, 1)}
                </Avatar>
                <Box> 
                  <Typography variant="body2" fontWeight={600}>{option.name ?? 'Unknown identity'}</Typography>
                  <Typography variant="caption" color="text.secondary">{shortKey(option.identityKey)}</Typography>
                </Box>
              </Stack>
            </li>
          )}
          renderInput={(params) => (
            <TextField
              {...params}
              label="Recipient"
              placeholder="Search by name or paste identity key"
              helperText="Peacock sends to a wallet identity key."
              onKeyDown={handleRecipientKeyDown}
            />
          )}
        />
        <Stack direction="row" spacing={1} alignItems="center" sx={{ minHeight: 32 }}>
          {resolvedIdentity && (
            <Stack direction="row" spacing={1} alignItems="center">
              <Avatar
                src={resolvedIdentity.avatarURL}
                sx={{ width: 28, height: 28 }}
              >
                {(resolvedIdentity.name ?? resolvedIdentity.identityKey ?? '?').slice(0, 1)}
              </Avatar>
              <Box>
                <Typography variant="body2" fontWeight={600}>
                  {resolvedIdentity.name ?? 'Unknown identity'}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {shortKey(resolvedIdentity.identityKey)}
                </Typography>
              </Box>
            </Stack>
          )}
          {identityError && (
            <Typography variant="caption" color="error">
              {identityError}
            </Typography>
          )}
        </Stack>
      </Stack>

      <Grid container spacing={1} alignItems="flex-start">
        <Grid item xs={12} sm={4}>
          <TextField
            select
            label="Currency"
            value={selectedCurrency}
            onChange={(e) => setSelectedCurrency(e.target.value as any)}
            fullWidth
          >
            {(chain === 'ttn' ? ['SATS'] : ['SATS', 'USD', 'GBP', 'EUR', 'BSV']).map((code) => (
              <MenuItem key={code} value={code}>{code}</MenuItem>
            ))}
          </TextField>
        </Grid>
        <Grid item xs={12} sm={8}>
          <TextField
            label={`Amount (${selectedCurrency})`}
            variant="outlined"
            value={amountInput}
            onChange={(e) => { setSendError(null); convertToSats(e.target.value, selectedCurrency) }}
            error={Boolean(amountError)}
            helperText={amountError || (!wantsRate || converterReady ? `Will send ${formatAmount(amount)}` :
              rateUnavailable ? 'Rates are unavailable. Choose sats to continue.' : 'Loading rates…')}
            fullWidth
            inputMode={selectedCurrency === 'SATS' ? 'numeric' : 'decimal'}
          />
        </Grid>
      </Grid>

      {sendError && (
        <Alert severity="error" onClose={() => setSendError(null)} sx={{ borderRadius: 2 }}>
          {sendError}
        </Alert>
      )}

      <Stack direction="row" spacing={1}>
        <Button
          variant="contained"
          disabled={!canSend}
          onClick={() => {
            if (localQuoteWallet) void performSend(beginReview())
            else setConfirmOpen(true)
          }}
          startIcon={sending ? <CircularProgress size={18} sx={{ color: 'black' }} /> : null}
          fullWidth
        >
          {sending ? 'Reviewing payment…' : 'Review and send'}
        </Button>
      </Stack>

      <Dialog open={confirmOpen} onClose={closeReview} aria-labelledby="peer-payment-review-title" fullWidth maxWidth="sm">
        <DialogTitle id="peer-payment-review-title">Confirm payment</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            <Typography variant="body2">From {shortKey(senderIdentity)} · {chain === 'ttn' ? 'TerraTestNet' : chain === 'main' ? 'Mainnet' : 'Testnet'}</Typography>
            <Box>
              <Typography variant="overline" color="text.secondary">Recipient</Typography>
              <Typography variant="body1" fontWeight={600}>
                {resolvedIdentity?.name ?? 'Unknown identity'}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {shortKey(effectiveRecipient)}
              </Typography>
            </Box>
            <Box>
              <Typography variant="overline" color="text.secondary">Recipient gets</Typography>
              {chain === 'ttn' || (prefersFiat && !fiatRateReady)
                ? <Typography variant="h6">{formatAmount(feeReview?.quote.recipientAmount ?? amount)}</Typography>
                : <Box>
                    {prefersFiat && <span aria-label="Approximate fiat amount">≈ </span>}<AmountDisplay>{amount}</AmountDisplay>
                    {prefersFiat && <Typography variant="caption" display="block">{formatAmount(amount)}</Typography>}
                  </Box>}
            </Box>
            {feeReview ? <Box role="status">
              <Typography color="text.secondary">Total from this wallet</Typography>
              <Typography variant="h6">{formatAmount(feeReview.quote.total)}</Typography>
              <Typography variant="body2" color="text.secondary">Network fee: {formatAmount(feeReview.quote.networkFee)} · Wallet storage fee: {formatAmount(feeReview.quote.storageFee)}</Typography>
              <Typography variant="body2" color="text.secondary">Your wallet reserves funds while you review. Cancel to release them.</Typography>
            </Box> : localQuoteWallet ? <Typography role="status">Checking the exact total and fees…</Typography> :
              <Typography variant="body2" color="text.secondary">Network and wallet storage fees can increase the debit.</Typography>}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={closeReview} disabled={sending && feeReview?.phase !== 'reviewing'}>
            Cancel
          </Button>
          <Button
            variant="contained"
            onClick={() => localQuoteWallet ? decideFeeReview.current?.(true) : void performSend()}
            disabled={localQuoteWallet ? feeReview?.phase !== 'reviewing' : !canSend || sending}
            startIcon={sending && feeReview?.phase !== 'reviewing' ? <CircularProgress size={16} sx={{ color: 'black' }} /> : null}
          >
            {feeReview?.phase === 'releasing' ? 'Cancelling…' : feeReview?.phase === 'sending' || (sending && !localQuoteWallet) ? 'Sending…' : 'Send now'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}

type PaymentListProps = {
  payments: IncomingPayment[]
  onRefresh: () => void
  peerPay: PeerPayClient | null
  loading: boolean
  identityClient: IdentityClient | null
  messageBoxHost: string
}

function PaymentList({ payments, onRefresh, peerPay, loading, identityClient, messageBoxHost }: PaymentListProps) {
  const [loadingById, setLoadingById] = useState<Record<string, 'accept' | 'return'>>({})
  const [senderDetails, setSenderDetails] = useState<Record<string, ResolvedIdentity>>({})

  const setLoadingFor = (id: string, action?: 'accept' | 'return') => {
    setLoadingById(prev => {
      if (action) return { ...prev, [id]: action }
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  useEffect(() => {
    if (!identityClient) return undefined
    const missingKeys = Array.from(new Set(payments.map((p) => p.sender))).filter((key) => !senderDetails[key])
    if (missingKeys.length === 0) return undefined

    let cancelled = false
    ;(async () => {
      for (const key of missingKeys) {
        try {
          const results = await identityClient.resolveByIdentityKey({ identityKey: key })
          if (cancelled) return
          const match = results?.[0]
          setSenderDetails(prev => ({
            ...prev,
            [key]: {
              identityKey: key,
              name: match?.name,
              badgeLabel: match?.badgeLabel,
              avatarURL: match?.avatarURL
            }
          }))
        } catch (error) {
          if (cancelled) return
          setSenderDetails(prev => ({
            ...prev,
            [key]: { identityKey: key }
          }))
        }
      }
    })()

    return () => { cancelled = true }
  }, [payments, identityClient, senderDetails])

  const acceptWithRetry = async (p: IncomingPayment) => {
    if (!peerPay) return false
    const id = String(p.messageId)
    setLoadingFor(id, 'accept')
    try {
      const result = await peerPay.acceptPayment(p)
      assertPeerPayAcceptanceSucceeded(result)
      return true
    } catch (firstError) {
      console.warn('[Payments] Payment acceptance failed; retrying refreshed message', firstError)
      try {
        const list = await peerPay.listIncomingPayments(messageBoxHost)
        const fresh = list.find(x => String(x.messageId) === id)
        if (!fresh) throw new Error('Payment not found on refresh')
        const result = await peerPay.acceptPayment(fresh)
        assertPeerPayAcceptanceSucceeded(result)
        return true
      } catch (retryError) {
        console.error('[Payments] Payment acceptance retry failed', retryError)
        return false
      }
    } finally {
      setLoadingFor(id)
    }
  }

  const accept = async (p: IncomingPayment) => {
    if (!peerPay) return
    const ok = await acceptWithRetry(p)
    if (!ok) toast.error(PEER_PAY_ACCEPTANCE_ERROR_MESSAGE)
    onRefresh()
  }

  const returnToSender = async (p: IncomingPayment) => {
    if (!peerPay) return
    const id = String(p.messageId)
    setLoadingFor(id, 'return')
    try {
      await peerPay.rejectPayment(p)
      toast.success('Payment returned')
    } catch (e) {
      toast.error((e as Error)?.message ?? 'Failed to return payment')
    } finally {
      setLoadingFor(id)
      onRefresh()
    }
  }

  const shortKey = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value

  return (
    <Paper elevation={2} sx={{ p: 2, width: '100%' }}>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={1}>
        <Typography variant="h6">Incoming payments</Typography>
        <Button onClick={onRefresh} disabled={loading}>
          Refresh
        </Button>
      </Box>

      {loading && <LinearProgress sx={{ mb: 1 }} />}

      {payments.length === 0 ? (
        <Alert severity="info" sx={{ mt: 1, borderRadius: 2 }}>No incoming payments yet.</Alert>
      ) : (
        <Stack spacing={1.5} mt={1}>
          {payments.map((p) => {
            const id = String(p.messageId)
            const isAccepting = loadingById[id] === 'accept'
            const isReturning = loadingById[id] === 'return'
            const disableActions = !peerPay || isAccepting || isReturning
            const sender = senderDetails[p.sender] ?? { identityKey: p.sender }

            return (
              <Box
                key={id}
                sx={{
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: 2,
                  p: 2,
                  bgcolor: 'background.paper'
                }}
              >
                <Grid container spacing={2} alignItems="center">
                  <Grid item xs={12} md={6}>
                    <Typography variant="subtitle2" color="text.secondary">From</Typography>
                    <Stack direction="row" spacing={1} alignItems="center" mt={0.5}>
                      <Avatar src={sender.avatarURL} sx={{ width: 36, height: 36 }}>
                        {(sender.name ?? sender.identityKey).slice(0, 1).toUpperCase()}
                      </Avatar>
                      <Box>
                        <Typography variant="body1" fontWeight={600}>{sender.name ?? 'Unverified sender'}</Typography>
                        <Tooltip title={sender.identityKey}>
                          <Typography variant="body2" color="text.secondary">
                            {shortKey(sender.identityKey)}
                          </Typography>
                        </Tooltip>
                      </Box>
                    </Stack>
                  </Grid>

                  <Grid item xs={12} md={3}>
                    <Typography variant="subtitle2" color="text.secondary">Amount</Typography>
                    <Typography variant="h6">{p.token.amount.toLocaleString()} sats</Typography>
                    <Typography variant="caption" color="text.secondary">Message {shortKey(id)}</Typography>
                  </Grid>

                  <Grid item xs={12} md={3}>
                    <Stack direction="row" spacing={1} justifyContent={{ xs: 'flex-start', md: 'flex-end' }}>
                      <Button
                        size="small"
                        variant="contained"
                        startIcon={
                          isAccepting ? <CircularProgress size={16} sx={{ color: 'black' }} /> : null
                        }
                        disabled={disableActions}
                        onClick={() => accept(p)}
                      >
                        {isAccepting ? 'Receiving…' : 'Accept'}
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        disabled={disableActions}
                        startIcon={
                          isReturning ? <CircularProgress size={16} sx={{ color: 'text.primary' }} /> : null
                        }
                        onClick={() => returnToSender(p)}
                      >
                        {isReturning ? 'Returning…' : 'Return'}
                      </Button>
                    </Stack>
                  </Grid>
                </Grid>
              </Box>
            )
          })}
        </Stack>
      )}
    </Paper>
  )
}

type ReceivePanelProps = {
  identityKey: string
  onCopy: () => void
  copied: boolean
}

function ReceivePanel({ identityKey, onCopy, copied }: ReceivePanelProps) {
  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          Share your identity key to receive payments.
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography
            variant="body2"
            sx={{
              fontFamily: 'monospace',
              bgcolor: 'action.hover',
              py: 1,
              px: 2,
              flexGrow: 1,
              overflow: 'hidden'
            }}
          >
            {identityKey || 'Loading identity key…'}
          </Typography>
          <IconButton
            size='small'
            onClick={onCopy}
            disabled={!identityKey}
            color={copied ? 'success' : 'default'}
          >
            {copied ? <CheckIcon fontSize='small' /> : <ContentCopyIcon fontSize='small' />}
          </IconButton>
        </Box>
      </Box>

      <Box sx={{ textAlign: 'center' }}>
        {identityKey ? (
          <QRCodeSVG value={identityKey} size={180} includeMargin />
        ) : (
          <Typography color="text.secondary">QR code available once your identity key loads.</Typography>
        )}
      </Box>
    </Stack>
  )
}

type BuyPanelProps = {
  wallet: WalletInterface | null
  satoshisPerUSD?: number
}

function BuyPanel({ wallet, satoshisPerUSD }: BuyPanelProps) {
  const [funding, setFunding] = useState(false)

  const openPurchase = async (pending = false) => {
    if (!wallet) return
    setFunding(true)
    try {
      const options = {
        title: 'Buy sats',
        introText: 'Use your card to add sats to Peacock.',
        postPurchaseText: 'Your balance will update when the purchase arrives.',
        cancelText: 'Close',
        marketSatoshisPerUSD: satoshisPerUSD
      }
      if (pending) {
        await showSatoshiShopPendingTransactionsModal(wallet, options)
      } else {
        await showSatoshiShopFundingModal(wallet, 0, options)
      }
    } finally {
      setFunding(false)
    }
  }

  return (
    <Stack spacing={2.5}>
      <Box>
        <Typography variant="h5">Add sats with a card</Typography>
        <Typography color="text.secondary" sx={{ mt: 0.75 }}>
          Purchases are handled by Satoshi Shop. Peacock will refresh your balance after the payment arrives.
        </Typography>
      </Box>
      {!wallet && <Alert severity="info">The wallet is still starting. Try again in a moment.</Alert>}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.25}>
        <Button variant="contained" disabled={!wallet || funding} onClick={() => void openPurchase()}>
          {funding ? 'Opening…' : 'Continue to purchase'}
        </Button>
        <Button variant="outlined" disabled={!wallet || funding} onClick={() => void openPurchase(true)}>
          Check pending purchases
        </Button>
      </Stack>
      <Alert severity="info" variant="outlined">Selling is not available yet, so Peacock does not advertise a sell action.</Alert>
    </Stack>
  )
}

export default function PeerPayRoute({ defaultRecipient }: PeerPayRouteProps) {
  const { managers, adminOriginator, clients, environment } = useContext(WalletContext)
  const location = useLocation()
  const navigate = useNavigate()
  const rates = useContext(ExchangeRateContext)

  const identityClient = clients.identityClient

  const walletClientForPeerPay = useMemo<WalletInterface | null>(() => {
    const pm = managers?.permissionsManager as any
    const underlying = pm?.underlying as WalletInterface | undefined
    return underlying ?? null
  }, [managers?.permissionsManager])

  const peerPay = useMemo(() => {
    if (!walletClientForPeerPay) return null
    return new WalletPeerPayClient({
      walletClient: walletClientForPeerPay,
      messageBoxHost: environment.messageBoxHost,
      enableLogging: false,
      originator: adminOriginator
    })
  }, [walletClientForPeerPay, adminOriginator, environment.messageBoxHost])

  const [payments, setPayments] = useState<IncomingPayment[]>([])
  const [loading, setLoading] = useState(false)
  const [snack, setSnack] = useState<{ open: boolean; msg: string; severity: 'success' | 'info' | 'warning' | 'error' }>({
    open: false,
    msg: '',
    severity: 'info',
  })
  const identityScope = useMemo(() => ({ wallet: walletClientForPeerPay, chain: environment.chain, originator: adminOriginator }),
    [walletClientForPeerPay, environment.chain, adminOriginator])
  const [identity, setIdentity] = useState<{ scope: typeof identityScope; key: string } | null>(null)
  const identityKey = identity?.scope === identityScope ? identity.key : ''
  const [copied, setCopied] = useState(false)
  const [activeTab, setActiveTab] = useState<'send' | 'receive' | 'buy'>(() => {
    const tabParam = new URLSearchParams(location.search).get('tab')
    return tabParam === 'receive' || tabParam === 'buy' ? tabParam : 'send'
  })

  const syncTabToUrl = useCallback((nextTab: 'send' | 'receive' | 'buy') => {
    const params = new URLSearchParams(location.search)
    params.set('tab', nextTab)
    navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: true })
  }, [location.pathname, location.search, navigate])

  useEffect(() => {
    const tabParam = new URLSearchParams(location.search).get('tab')
    const nextTab = tabParam === 'receive' || tabParam === 'buy' ? tabParam : 'send'
    if (nextTab !== activeTab) {
      setActiveTab(nextTab)
    }
  }, [location.search, activeTab])

  const fetchPayments = useCallback(async () => {
    if (!peerPay) return
    setLoading(true)
    try {
      const list = await peerPay.listIncomingPayments(environment.messageBoxHost)
      setPayments(list)
    } catch (e) {
      setSnack({ open: true, msg: (e as Error)?.message ?? 'Failed to load payments', severity: 'error' })
    } finally {
      setLoading(false)
    }
  }, [peerPay, environment.messageBoxHost])

  useEffect(() => {
    fetchPayments()
  }, [fetchPayments])

  useEffect(() => {
    let mounted = true
    if (!peerPay) return undefined

    ; (async () => {
      try {
        await peerPay.initializeConnection()
        await peerPay.listenForLivePayments({
          overrideHost: environment.messageBoxHost,
          onPayment: (payment) => {
            if (!mounted) return
            setPayments((prev) => prev.some(existing => existing.messageId === payment.messageId) ? prev : [...prev, payment])
            setSnack({ open: true, msg: 'New incoming payment', severity: 'success' })
          },
        })
      } catch (e) {
        toast.error((e as Error)?.message ?? 'Failed to start live payments')
      }
    })()

    return () => {
      mounted = false
      peerPay.disconnectWebSocket?.().catch(() => { /* ignore */ })
    }
  }, [peerPay, environment.messageBoxHost])

  useEffect(() => {
    if (!identityScope.wallet || !identityScope.originator) return undefined

    let mounted = true
    identityScope.wallet.getPublicKey({ identityKey: true }, identityScope.originator)
      .then(({ publicKey }) => {
        if (mounted) setIdentity({ scope: identityScope, key: publicKey.toLowerCase() })
      })
      .catch(() => {
        if (mounted) setIdentity(null)
      })

    return () => { mounted = false }
  }, [identityScope])

  const handleCopyIdentityKey = useCallback(() => {
    if (!identityKey) return
    navigator.clipboard.writeText(identityKey).catch(() => { /* ignore */ })
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }, [identityKey])

  return (
    <Container maxWidth="md">
      <Box sx={{ minHeight: '100vh', py: 5 }}>
        <Typography variant="h4" sx={{ mb: 0.5 }}>
          Payments
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          Send to an identity, receive pending payments, or add sats.
        </Typography>

        <Paper elevation={2} sx={{ mb: 3 }}>
          <Tabs
            aria-label="Payment actions"
            value={activeTab}
            onChange={(_, value) => {
              const nextTab = value as 'send' | 'receive' | 'buy'
              setActiveTab(nextTab)
              syncTabToUrl(nextTab)
            }}
            indicatorColor="primary"
            textColor="primary"
            variant="fullWidth"
          >
            <Tab label="Send" value="send" />
            <Tab label="Receive" value="receive" />
            <Tab label="Buy sats" value="buy" />
          </Tabs>

          <Box sx={{ p: 3 }}>
            {activeTab === 'send' ? (
              <PaymentForm
                peerPay={peerPay}
                messageBoxHost={environment.messageBoxHost}
                onSent={fetchPayments}
                walletClient={walletClientForPeerPay} senderIdentity={identityKey} chain={environment.chain} adminOriginator={adminOriginator}
                defaultRecipient={defaultRecipient}
                identityClient={identityClient}
              />
            ) : activeTab === 'receive' ? (
              <ReceivePanel identityKey={identityKey} onCopy={handleCopyIdentityKey} copied={copied} />
            ) : (
              <BuyPanel wallet={walletClientForPeerPay} satoshisPerUSD={rates?.satoshisPerUSD} />
            )}
          </Box>
        </Paper>

        {activeTab === 'receive' && (
          <PaymentList
            payments={payments}
            onRefresh={fetchPayments}
            peerPay={peerPay}
            messageBoxHost={environment.messageBoxHost}
            loading={loading}
            identityClient={identityClient}
          />
        )}

        <Snackbar
          open={snack.open}
          autoHideDuration={3500}
          onClose={() => setSnack((s) => ({ ...s, open: false }))}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        >
          <Alert severity={snack.severity} onClose={() => setSnack((s) => ({ ...s, open: false }))} variant="filled" sx={{ width: '100%' }}>
            {snack.msg}
          </Alert>
        </Snackbar>
      </Box>
    </Container>
  )
}
