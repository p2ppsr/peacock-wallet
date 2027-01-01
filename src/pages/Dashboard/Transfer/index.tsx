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
import { parseReceivingLink, receivingLink } from './paymentRoute'
import { permissionActionColors } from '../../../components/Theme'
import type { PeerPayClient, IncomingPayment } from '@bsv/message-box-client'
import { watchReceiveInbox } from './watchReceiveInbox'
import { notifyWalletActivityCommitted, notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'
import { PaymentInbox } from './paymentInbox'
import type { IdentityClient, WalletInterface } from '@bsv/sdk'
import { Wallet } from '@bsv/wallet-toolbox-client'
import { WalletContext } from '../../../WalletContext'
import { toast } from 'react-toastify'
import { useLocation, useNavigate } from 'react-router-dom'
import { ExchangeRateContext } from '../../../components/AmountDisplay/ExchangeRateContextProvider'
import AmountDisplay from '../../../components/AmountDisplay'
import { isSupportedFiatCurrency } from '../../../utils/currency'
import type { WalletChain } from '../../../config'
import { showSatoshiShopFundingModal, showSatoshiShopPendingTransactionsModal } from '../../Shop/shopModal'
import { guardAmountPaste, walletUnit, exactSats, validSats, type AmountDraft } from '../../../utils/walletAmount'
import { unsupportedRecipient } from '../../../utils/unsupportedRecipient'
import {
  receiveOnlyWallet,
  receivePayment,
  reviewIncomingPayments,
  type InboxReview,
  paymentOutput,
  mergeNotices,
  PEER_PAY_ACCEPTANCE_ERROR_MESSAGE,
  PaymentNotImported
} from './peerPayAcceptance'
import {
  checkSavedPayment,
  deliverSavedPayment,
  listSavedPayments,
  deliveryUnknown,
  uncertainPayment,
  unreadablePayments,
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
  amountToReturn?: number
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

const receiptLayout = {
  '& .MuiAlert-icon': { display: { xs: 'none', sm: 'flex' } },
  '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' }
}

function PaymentForm({ peerPay, messageBoxHost, onSent, defaultRecipient, amountToReturn, identityClient, walletClient, senderIdentity, chain, adminOriginator }: PaymentFormProps) {
  const [searchValue, setSearchValue] = useState(defaultRecipient ?? '')
  const [options, setOptions] = useState<ResolvedIdentity[]>([])
  const [selectedCurrency, setSelectedCurrency] = useState<'SATS' | 'USD' | 'GBP' | 'EUR' | 'BSV'>('SATS')
  const [sending, setSending] = useState(false)
  const [feeReview, setFeeReview] = useState<FeeReview | null>(null)
  const decideFeeReview = useRef<((allow: boolean) => void) | null>(null)
  const [resolvedIdentity, setResolvedIdentity] = useState<ResolvedIdentity | null>(defaultRecipient ? { identityKey: defaultRecipient } : null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [lastSent, setLastSent] = useState<{ identity: ResolvedIdentity; amount: number } | null>(null)
  const [savedRevision, setSavedRevision] = useState(0)
  const [checked, setChecked] = useState<{ id: string; message: string } | null>(null)
  const { settings } = useContext(WalletContext)
  const rates = useContext(ExchangeRateContext)
  const { isFiatPreferred, satoshisPerUSD, fiatPerUSD } = rates
  const preferredCurrency = String(settings.currency ?? '').toUpperCase()
  const prefersFiat = preferredCurrency ? isSupportedFiatCurrency(preferredCurrency) : isFiatPreferred
  const fiatRateReady = Number.isFinite(satoshisPerUSD) && satoshisPerUSD > 0 &&
    (!preferredCurrency || preferredCurrency === 'USD' || Number.isFinite(fiatPerUSD[preferredCurrency]))
  const sendingRef = useRef(false)
  const lookupGeneration = useRef(0)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchNotice, setSearchNotice] = useState<string | null>(null)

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

  const unit = walletUnit(selectedCurrency, rates, chain === 'ttn')
  const [draft, setDraft] = useState<AmountDraft>(() => ({
    text: validSats(amountToReturn) ? String(amountToReturn) : '', key: unit.key
  }))
  const stale = draft.key === 'expired' || (!!draft.text && draft.key !== unit.key)
  useLayoutEffect(() => {
    if (stale && draft.text) setDraft({ text: '', key: 'expired' })
  }, [stale, draft.text])
  const amountInput = stale ? '' : draft.text
  const parsed = unit.parse(amountInput)
  const amount = parsed.satoshis ?? 0
  const amountError = stale ? 'The rate changed. Enter the amount again.' : draft.error || parsed.error
  const shortKey = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value
  const formatAmount = (value: number) => exactSats(value, chain === 'ttn')

  const rejectUnsupportedRecipient = useCallback((value: string) => {
    const notice = unsupportedRecipient(value)
    if (!notice) return false
    lookupGeneration.current += 1
    setSearchLoading(false)
    setSearchValue('')
    setOptions([])
    setResolvedIdentity(null)
    setDraft({ text: '', key: unit.key })
    setSearchNotice(notice)
    return true
  }, [unit.key])

  const fetchIdentities = useCallback(async (query: string) => {
    const generation = ++lookupGeneration.current
    const trimmed = query.trim()
    if (rejectUnsupportedRecipient(trimmed) || !identityClient) return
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
  }, [identityClient, rejectUnsupportedRecipient])

  const handleSearchChange = useCallback((_: unknown, value: string, reason: string) => {
    if (reason === 'reset' || reason === 'selectOption') return
    lookupGeneration.current += 1
    setSearchLoading(false)
    if (rejectUnsupportedRecipient(value.trim())) return
    setSearchNotice(null)
    setResolvedIdentity(previous => previous?.identityKey === value.trim() ? previous : null)
    setSearchValue(value)
    const trimmed = value.trim()

    if (/^peerpay:/i.test(trimmed)) {
      setOptions([])
      setResolvedIdentity(null)
      const target = parseReceivingLink(trimmed, chain)
      if (target?.amount !== undefined) {
        setSelectedCurrency('SATS')
        setDraft({ text: String(target.amount), key: walletUnit('SATS', rates, chain === 'ttn').key })
      }
      return
    }
    if (!trimmed) {
      setResolvedIdentity(null)
      setOptions([])
      return
    }
    fetchIdentities(trimmed)
  }, [fetchIdentities, chain, rates, rejectUnsupportedRecipient])

  const handleSelectIdentity = useCallback((_: unknown, value: ResolvedIdentity | string | null) => {
    lookupGeneration.current += 1
    setSearchLoading(false)
    if (value === null) {
      setSearchValue('')
      setResolvedIdentity(null)
      return
    }
    if (typeof value === 'string') {
      if (rejectUnsupportedRecipient(value.trim())) return
      setSearchNotice(null)
      setSearchValue(value)
      setResolvedIdentity(null)
      if (!/^peerpay:/i.test(value.trim())) fetchIdentities(value)
      return
    }
    if (!value.identityKey) {
      setResolvedIdentity(null)
      return
    }
    setResolvedIdentity(value)
    setSearchNotice(null)
    setSearchValue(value.identityKey)
  }, [fetchIdentities, rejectUnsupportedRecipient])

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

  const link = /^peerpay:/i.test(searchValue.trim()) ? searchValue.trim() : undefined
  const requested = link ? parseReceivingLink(link, chain) : undefined
  const effectiveRecipient = (requested?.identityKey ?? resolvedIdentity?.identityKey ?? searchValue).trim().toLowerCase()
  const hasRecipient = effectiveRecipient.length > 0
  const isRecipientLikelyValid = identityKeyPattern.test(effectiveRecipient)

  const identityError = link && !requested
    ? 'Check the payment link and wallet network.'
    : requested?.amount !== undefined && amount !== requested.amount
      ? 'Use the amount requested in the payment link.'
      : hasRecipient && !isRecipientLikelyValid
        ? 'Paste a full identity key or search by name.'
        : null

  const alreadySaved = saved?.some(payment => payment.recipient === effectiveRecipient && payment.amount === amount)
  const canSend = !!walletClient && !!senderIdentity && peerPay !== null && hasRecipient &&
    !identityError && isRecipientLikelyValid && amount > 0 && !sending && saved !== null && !alreadySaved

  const { confirmOpen, setConfirmOpen, beginReview, assertCurrent } = usePaymentReview({
    wallet: walletClient, client: peerPay, sender: senderIdentity, recipient: effectiveRecipient,
    chain, amount, route: link ?? 'identity', host: messageBoxHost, entry: JSON.stringify([unit.key, amountInput])
  }, message => { if (!stale) setSendError(message) })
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
    return { ...scope, link, wallet: walletClient, assertCurrent: () => {
      if (currentScope.current !== scope) throw new SavedPaymentError('The sending wallet changed. Open the original wallet to continue.')
      verifyReview?.()
    } }
  }
  const reportError = (error: unknown) => {
    setSendError(error instanceof SavedPaymentError ? error.message : uncertainPayment)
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
      setDraft({ text: '', key: unit.key })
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
      {amountToReturn && defaultRecipient === effectiveRecipient && !lastSent && (
        <Alert severity="info">This is a new payment. Review the amount and fees before sending. Cancelling keeps your received funds.</Alert>
      )}
      {lastSent && (
        <Alert
          severity="success"
          onClose={() => setLastSent(null)}
          sx={{ ...receiptLayout, borderRadius: 2 }}
        >
          <AlertTitle>Sent to the recipient’s inbox</AlertTitle>
          {formatAmount(lastSent.amount)} to {lastSent.identity.name ?? shortKey(lastSent.identity.identityKey)}. The recipient can accept it in Receive.
        </Alert>
      )}
      {saved === null && <Alert severity="error" sx={receiptLayout}>{unreadablePayments}</Alert>}
      {saved && saved.length > 0 && (
        <Box component="section" aria-label="Saved payments">
          <Stack spacing={1.5}>
            <Typography variant="h6">Saved payments</Typography>
            {saved.map(payment => (
              <Alert key={payment.id} severity="warning" sx={receiptLayout}>
                <AlertTitle>{formatAmount(payment.amount)} to {shortKey(payment.recipient)}</AlertTitle>
                <Typography variant="body2" role={checked?.id === payment.id ? 'status' : undefined}>
                  {checked?.id === payment.id ? checked.message : (
                    payment.state === 'pending' ? deliveryUnknown : uncertainPayment
                  )}
                </Typography>
                <Stack direction="row" flexWrap="wrap" gap={1} sx={{
                  ...permissionActionColors, mt: 1,
                  '& button': { px: 1, minHeight: 44, maxWidth: '100%', whiteSpace: 'normal' }
                }}>
                  {payment.state === 'pending' && <Button variant="contained" disabled={sending} onClick={() => void recover(payment, true)}>Retry delivery</Button>}
                  <Button variant="outlined" disabled={sending} onClick={() => void recover(payment, false)}>Check wallet record</Button>
                </Stack>
              </Alert>
            ))}
          </Stack>
        </Box>
      )}

      <Stack spacing={1}>
        <Typography variant="subtitle2" color="text.secondary">
          {chain === 'main' ? 'Search by name or paste a payment link or identity key.' : 'Search by name or paste a test wallet identity key.'}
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
              placeholder={chain === 'main' ? 'Name, link or identity key' : 'Name or identity key'}
              error={!!searchNotice}
              helperText={searchNotice || (requested ? `To ${shortKey(requested.identityKey)} at ${new URL(requested.host).hostname}` : undefined)}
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
                  {resolvedIdentity.name ?? (amountToReturn && defaultRecipient === effectiveRecipient ? 'Original sender' : 'Unknown identity')}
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
            onChange={event => {
              setSelectedCurrency(event.target.value as typeof selectedCurrency)
              setDraft({ text: '', key: '' })
              setSendError(null)
            }}
            fullWidth
          >
            {(chain === 'ttn' ? ['SATS'] : ['SATS', 'USD', 'GBP', 'EUR', 'BSV']).map((code) => (
              <MenuItem key={code} value={code}>{code}</MenuItem>
            ))}
          </TextField>
        </Grid>
        <Grid item xs={12} sm={8}>
          <TextField
            label={`Amount (${unit.label})`}
            variant="outlined"
            sx={{
              containerType: 'inline-size',
              // Keep the unit visible when the floating label cannot fit.
              '@container (max-width: 12rem)': {
                '& .MuiInputLabel-root': {
                  position: 'static', transform: 'none', maxWidth: '100%', mb: 0.5,
                  whiteSpace: 'normal', textWrap: 'balance', overflowWrap: 'anywhere', pointerEvents: 'auto'
                },
                '& .MuiOutlinedInput-notchedOutline legend': { maxWidth: 0 }
              }
            }}
            value={amountInput}
            onPaste={guardAmountPaste(unit.key, setDraft)}
            onChange={event => { setSendError(null); setDraft({ text: event.target.value, key: unit.key }) }}
            error={Boolean(amountError)}
            helperText={amountError || (!unit.available ? 'Rates unavailable. Choose sats to continue.' :
              amount ? `Will send ${formatAmount(amount)}` : undefined)}
            fullWidth
            inputProps={{ inputMode: unit.numeric ? 'numeric' : 'decimal' }}
          />
        </Grid>
      </Grid>

      {sendError && (
        <Alert severity="error" onClose={() => setSendError(null)}
          sx={{ borderRadius: 2, '& .MuiAlert-message': { overflowWrap: 'anywhere' } }}>
          {sendError}
        </Alert>
      )}

      <Stack direction="row" sx={permissionActionColors} spacing={1}>
        <Button
          variant="contained"
          disabled={!canSend}
          sx={{ '&.Mui-disabled': { backgroundImage: 'none', bgcolor: 'action.disabledBackground', color: 'text.secondary' } }}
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

      <Dialog sx={permissionActionColors} open={confirmOpen} onClose={closeReview} aria-labelledby="peer-payment-review-title" fullWidth maxWidth="sm">
        <DialogTitle id="peer-payment-review-title">Confirm payment</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            <Typography variant="body2">From {shortKey(senderIdentity)} · {chain === 'ttn' ? 'TerraTestNet' : chain === 'main' ? 'Mainnet' : 'Testnet'}</Typography>
            <Box>
              <Typography variant="overline" color="text.secondary">Recipient</Typography>
              <Typography variant="body1" fontWeight={600}>
                {resolvedIdentity?.name ?? (amountToReturn && defaultRecipient === effectiveRecipient ? 'Original sender' : 'Unknown identity')}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {shortKey(effectiveRecipient)}{requested ? ` · ${new URL(requested.host).hostname}` : ''}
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
        <DialogActions sx={{ p: 2, gap: 1, flexWrap: 'wrap', '& button': { minHeight: 44 } }}>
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

import { readReceiptAttempts, rememberReceiptAttempt, forgetReceiptAttempt, verifyReceiptAttempt, type ReceiptAttempt } from './receiptAttempts'

type PaymentListProps = {
  payments: IncomingPayment[]
  credited: IncomingPayment[]
  unchecked: IncomingPayment[]
  onRefresh: () => Promise<void>
  onAccept: (payment: IncomingPayment) => ReturnType<typeof receivePayment>
  onCheckReceipt: (attempt: ReceiptAttempt) => Promise<boolean>
  peerPay: PeerPayClient | null
  loading: boolean
  identityClient: IdentityClient | null
  chain: WalletChain
  unavailable: boolean
  onSendBack: (payment: IncomingPayment) => void
  receiptOwner: string
  walletRecordReady: boolean
  walletRecordScope?: object
  receiptStore?: Storage
  needsDetails?: number
  moreAvailable?: boolean
}

export function PaymentList({ payments, credited, unchecked, onRefresh, onAccept, onCheckReceipt, peerPay, loading, identityClient, chain, unavailable, onSendBack, receiptOwner, walletRecordReady, walletRecordScope, receiptStore: requestedReceiptStore, needsDetails = 0, moreAvailable = false }: PaymentListProps) {
  const receiptStore = useMemo(() => {
    if (requestedReceiptStore) return requestedReceiptStore
    try { return typeof localStorage === 'undefined' ? undefined : localStorage }
    catch { return undefined }
  }, [requestedReceiptStore])
  const requireReceiptStore = () => {
    if (!receiptStore) throw Error('Couldn’t read saved receipt checks. Check your wallet activity before receiving again.')
    return receiptStore
  }
  const receiptScope = useMemo(() => ({ owner: receiptOwner, chain, store: receiptStore, wallet: walletRecordScope }),
    [receiptOwner, chain, receiptStore, walletRecordScope])
  const currentReceiptScope = useRef<typeof receiptScope | null>(null)
  useLayoutEffect(() => {
    currentReceiptScope.current = receiptScope
    return () => { currentReceiptScope.current = null }
  }, [receiptScope])
  const [receiving, setReceiving] = useState<IncomingPayment>()
  const [confirmed, setConfirmed] = useState<Set<string>>(() => new Set())
  const [received, setReceived] = useState<{ payment: IncomingPayment; previous: boolean }>()
  const [verifiedReceipt, setVerifiedReceipt] = useState<ReceiptAttempt>()
  const [checking, setChecking] = useState<string>()
  const [checkAdvice, setCheckAdvice] = useState<{ output: string; message: string }>()
  const [initialAttempts] = useState(() => {
    try { return { attempts: readReceiptAttempts(requireReceiptStore(), receiptOwner, chain), error: '' } }
    catch { return { attempts: [] as ReceiptAttempt[], error: 'Couldn’t read saved receipt checks. Check your wallet activity before receiving again.' } }
  })
  const [receiptError, setReceiptError] = useState(initialAttempts.error)
  const [uncertain, setUncertain] = useState<ReceiptAttempt[]>(initialAttempts.attempts)
  const checkAttempts = useCallback(() => {
    try {
      setUncertain(readReceiptAttempts(requireReceiptStore(), receiptOwner, chain))
      setReceiptError('')
    } catch { setReceiptError('Couldn’t read saved receipt checks. Check your wallet activity before receiving again.') }
  }, [receiptStore, receiptOwner, chain])
  useEffect(checkAttempts, [checkAttempts])
  const [retryable, setRetryable] = useState<IncomingPayment>()
  const accepting = useRef(false)
  const refreshingAfterAccept = useRef(false)
  const [refreshingReceipt, setRefreshingReceipt] = useState(false)
  const [senderDetails, setSenderDetails] = useState<Record<string, ResolvedIdentity>>({})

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

  useEffect(() => {
    const creditedOutputs = new Set(credited.map(paymentOutput))
    const verified = (row: ReceiptAttempt) => credited.some(payment => paymentOutput(payment) === row.output &&
      payment.sender === row.sender && payment.token.amount === row.amount &&
      (!row.derivationPrefix || (payment.token.customInstructions.derivationPrefix === row.derivationPrefix &&
        payment.token.customInstructions.derivationSuffix === row.derivationSuffix)))
    const remaining = uncertain.filter(payment => !verified(payment))
    if (remaining.length !== uncertain.length) {
      try {
        for (const row of uncertain) if (verified(row)) forgetReceiptAttempt(requireReceiptStore(), receiptOwner, chain, row.output)
        setUncertain(remaining)
      } catch { setReceiptError('Couldn’t update the saved receipt check. Check your wallet activity.') }
    }
    const retryablePoint = retryable && paymentOutput(retryable)
    if (retryablePoint && creditedOutputs.has(retryablePoint)) setRetryable(undefined)
  }, [credited, uncertain, retryable, receiptStore, receiptOwner, chain])

  const accept = async (payment: IncomingPayment, output: string) => {
    if (!receiptOwner || !peerPay || accepting.current || refreshingAfterAccept.current || loading || unavailable || receiptError || confirmed.has(output) ||
        uncertain.some(previous => previous.output === output)) return
    accepting.current = true
    setReceiving(payment)
    setRetryable(undefined)
    setReceived(undefined)
    let saved = false
    const attempt: ReceiptAttempt = {
      version: 1, output, amount: payment.token.amount, sender: payment.sender,
      derivationPrefix: payment.token.customInstructions?.derivationPrefix,
      derivationSuffix: payment.token.customInstructions?.derivationSuffix
    }
    try {
      rememberReceiptAttempt(requireReceiptStore(), receiptOwner, chain, attempt)
      saved = true
      const result = await onAccept(payment)
      forgetReceiptAttempt(requireReceiptStore(), receiptOwner, chain, output)
      setConfirmed(previous => new Set(previous).add(output))
      setReceived({ payment, previous: result === 'already-received' })
    } catch (error) {
      if (!saved) {
        setReceiptError(error instanceof Error ? error.message : 'Couldn’t save this receipt check.')
        try { setUncertain(readReceiptAttempts(requireReceiptStore(), receiptOwner, chain)) } catch { /* Keep the persistence error visible. */ }
      } else if (error instanceof PaymentNotImported) {
        try {
          forgetReceiptAttempt(requireReceiptStore(), receiptOwner, chain, output)
          setRetryable(payment)
        } catch { setUncertain(previous => [...previous.filter(item => item.output !== output), attempt]) }
      } else setUncertain(previous => [...previous.filter(item => item.output !== output), attempt])
    } finally {
      // The wallet attempt and its durable marker are settled. Read-only
      // recovery can proceed while the relay refresh is still pending.
      refreshingAfterAccept.current = true
      setRefreshingReceipt(true)
      accepting.current = false
      setReceiving(undefined)
      try {
        await onRefresh()
      } catch {
        // Relay failures must not undo the wallet outcome or hide its recovery.
      } finally {
        refreshingAfterAccept.current = false
        setRefreshingReceipt(false)
      }
    }
  }

  const checkReceipt = async (attempt: ReceiptAttempt) => {
    if (!receiptOwner || !walletRecordReady || accepting.current || receiptError || currentReceiptScope.current !== receiptScope) return
    accepting.current = true
    setChecking(attempt.output)
    setCheckAdvice(undefined)
    try {
      const verified = await onCheckReceipt(attempt)
      if (currentReceiptScope.current !== receiptScope) return
      if (verified !== true) {
        setCheckAdvice({ output: attempt.output, message: 'Not yet verified in this wallet. Check Activity. Don’t ask for another payment.' })
        return
      }
      forgetReceiptAttempt(requireReceiptStore(), receiptOwner, chain, attempt.output)
      setUncertain(previous => previous.filter(row => row.output !== attempt.output))
      setConfirmed(previous => new Set(previous).add(attempt.output))
      setVerifiedReceipt(attempt)
      notifyWalletActivityCommitted()
      notifyWalletBalanceUpdated()
    } catch {
      if (currentReceiptScope.current !== receiptScope) return
      setCheckAdvice({ output: attempt.output, message: 'Couldn’t verify the original payment. Check Activity. Don’t ask for another payment.' })
    } finally {
      accepting.current = false
      setChecking(undefined)
    }
  }

  const shortKey = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value

  const amountText = (payment: IncomingPayment) => `${payment.token.amount.toLocaleString()} ${chain === 'ttn' ? 'test sats' : 'sats'}`
  const rows = useMemo(() => payments.map(payment => ({ payment, output: paymentOutput(payment) })), [payments])
  const unreadable = rows.some(row => !row.output)
  const uncertainOutputs = new Set(uncertain.map(payment => payment.output))
  const pending = rows.filter(row => row.output && !confirmed.has(row.output) && !uncertainOutputs.has(row.output))
  const earlier = credited.filter(payment => !confirmed.has(paymentOutput(payment)))

  return (
    <Paper elevation={2} sx={{ p: 2, width: '100%', overflowWrap: 'anywhere', ...receiptLayout }}>
      <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" mb={1}>
        <Typography component="h2" variant="h6">Incoming payments</Typography>
        <Button sx={{ minHeight: 44 }} onClick={() => { checkAttempts(); void onRefresh() }} disabled={loading || refreshingReceipt || !!receiving || !!checking}>
          {refreshingReceipt ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Box>

      {(loading || refreshingReceipt) && <LinearProgress aria-label="Updating incoming payments" sx={{ mb: 1 }} />}
      {refreshingReceipt && uncertain.length > 0 && <Typography role="status" variant="body2" sx={{ mb: 1 }}>Updating new payments. You can check the saved payment now.</Typography>}

      {needsDetails > 0 && <Alert severity="warning">
        <Typography>Payment needs details</Typography>
        <Typography>Some original payment details couldn’t be read. They have not been removed. Refresh to check again, or ask the sender to resend the original details. Don’t ask them to pay again.</Typography>
      </Alert>}
      {moreAvailable && <Alert severity="info">More payments are available than this view can show. Refresh checks the first group again. Contact support if an older payment is missing.</Alert>}
      {receiptError && <Alert severity="warning">{receiptError}</Alert>}
      {unavailable && <Alert severity="warning">Could not check for new payments. Try Refresh.{walletRecordReady && uncertain.length > 0 && ' You can still check the saved payment below.'}</Alert>}
      {unreadable && !unavailable && <Alert severity="warning">Some payments couldn’t be verified. Refresh to check again.</Alert>}
      {earlier.length > 0 && (
        <Alert role="status" severity="info">
          {earlier.length === 1
            ? `You already received ${amountText(earlier[0])} from ${shortKey(earlier[0].sender)}.`
            : 'These earlier payments were already received.'} No action needed.
        </Alert>
      )}
      {unchecked.length > 0 && (
        <Alert severity="warning">
          Couldn’t verify {unchecked.length === 1 ? `${amountText(unchecked[0])} from ${shortKey(unchecked[0].sender)}` : 'some receipts'}.
          {' '}Check your wallet activity. Don’t ask for another payment.
        </Alert>
      )}
      {retryable && <Alert role="status" severity="info">Payment needs another review. Refresh to check it again.</Alert>}
      {uncertain.map(payment => <Alert key={payment.output} severity="warning"><Typography>{payment.amount.toLocaleString()} {chain === 'ttn' ? 'test sats' : 'sats'} from {shortKey(payment.sender)}. {PEER_PAY_ACCEPTANCE_ERROR_MESSAGE}</Typography><Button sx={{ mt: 1, minHeight: 44, maxWidth: '100%', whiteSpace: 'normal' }} disabled={!receiptOwner || !walletRecordReady || !!receiving || !!checking || !!receiptError} onClick={() => { void checkReceipt(payment) }}>{checking === payment.output ? 'Checking wallet record…' : 'Check wallet record'}</Button>{checkAdvice?.output === payment.output && <Typography role="status">{checkAdvice.message}</Typography>}</Alert>)}
      {verifiedReceipt && <Alert role="status" severity="info">You already received {verifiedReceipt.amount.toLocaleString()} {chain === 'ttn' ? 'test sats' : 'sats'} from {shortKey(verifiedReceipt.sender)} in this wallet. No money moved this time.</Alert>}
      {received && (
        <Alert role="status" severity={received.previous ? 'info' : 'success'} sx={{ overflowWrap: 'anywhere' }}>
          {received.previous ? (
            <Typography>You already received {amountText(received.payment)} from {shortKey(received.payment.sender)}. No money moved this time.</Typography>
          ) : (
            <>
              <Typography>Received {amountText(received.payment)} from {shortKey(received.payment.sender)}.</Typography>
              <Button variant="outlined" sx={{ mt: 1, minHeight: 44, px: 1, maxWidth: '100%' }} onClick={() => onSendBack(received.payment)}>
                Review return
              </Button>
            </>
          )}
        </Alert>
      )}
      {pending.length === 0 ? (
        !earlier.length && !unchecked.length && !uncertain.length && !retryable && !receiptError && !unavailable && !unreadable && !needsDetails && !moreAvailable && !received && !verifiedReceipt && !loading && <Alert severity="info" sx={{ mt: 1, borderRadius: 2 }}>No incoming payments yet.</Alert>
      ) : (
        <Stack spacing={1.5} mt={1}>
          {pending.map(({ payment: p, output }) => {
            const id = String(p.messageId)
            const isAccepting = receiving === p
            const disableActions = !receiptOwner || !peerPay || Boolean(receiving) || !!checking || loading || refreshingReceipt || unavailable || !!receiptError
            const sender = senderDetails[p.sender] ?? { identityKey: p.sender }

            return (
              <Box
                key={JSON.stringify([id, p.sender, output, p.token.customInstructions])}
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
                      <Box sx={{ minWidth: 0 }}>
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
                    <Typography variant="h6">{amountText(p)}</Typography>
                  </Grid>

                  <Grid item xs={12} md={3}>
                    <Stack sx={permissionActionColors} direction="row" spacing={1} justifyContent={{ xs: 'flex-start', md: 'flex-end' }}>
                      <Button
                        sx={{
                          minHeight: 44, px: 1.5, maxWidth: '100%',
                          '&.Mui-disabled': {
                            backgroundImage: 'none', boxShadow: 'none',
                            backgroundColor: 'action.disabledBackground', color: 'text.secondary'
                          }
                        }}
                        aria-label={(isAccepting ? 'Receiving ' : 'Accept ') + amountText(p) + ' from ' + shortKey(p.sender)}
                        variant="contained"
                        startIcon={
                          isAccepting ? <CircularProgress size={16} color="inherit" /> : null
                        }
                        disabled={disableActions}
                        onClick={() => output && accept(p, output)}
                      >
                        {isAccepting ? 'Receiving…' : 'Accept'}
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
  onCopy: (value: string) => void
  link?: string
  copied: string
}

function ReceivePanel({ identityKey, link, onCopy, copied }: ReceivePanelProps) {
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
              minWidth: 0, overflowWrap: 'anywhere'
            }}
          >
            {identityKey || 'Loading identity key…'}
          </Typography>
          <IconButton
            aria-label="Copy identity key"
            sx={{ minHeight: 44, minWidth: 44 }}
            onClick={() => onCopy(identityKey)}
            disabled={!identityKey}
            color={copied && copied === identityKey ? 'success' : 'default'}
          >
            {copied && copied === identityKey ? <CheckIcon fontSize='small' /> : <ContentCopyIcon fontSize='small' />}
          </IconButton>
        </Box>
      </Box>

      {link && <Button variant="outlined" sx={{ minHeight: 44 }} onClick={() => onCopy(link)}>
        {copied === link ? 'Link copied' : 'Copy payment link'}
      </Button>}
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
  const { managers, adminOriginator, clients, environment, activeProfile } = useContext(WalletContext)
  const location = useLocation()
  const navigate = useNavigate()
  const rates = useContext(ExchangeRateContext)

  const identityClient = clients.identityClient
  const profile = activeProfile?.identityKey

  const walletClientForPeerPay = useMemo<WalletInterface | null>(() => {
    const pm = managers?.permissionsManager as any
    const underlying = pm?.underlying as WalletInterface | undefined
    return underlying ?? null
  }, [managers?.permissionsManager])

  const peerPay = useMemo(() => {
    if (!walletClientForPeerPay) return null
    if (walletClientForPeerPay instanceof Wallet && (walletClientForPeerPay.chain !== environment.chain ||
        (profile && walletClientForPeerPay.identityKey !== profile))) return null
    return new PaymentInbox({
      walletClient: receiveOnlyWallet(walletClientForPeerPay),
      chain: environment.chain,
      enableLogging: false,
      originator: adminOriginator
    })
  }, [walletClientForPeerPay, adminOriginator, environment.chain, profile, managers?.storageManager])

  const [payments, setPayments] = useState<IncomingPayment[]>([])
  const [needsDetails, setNeedsDetails] = useState(0)
  const [moreAvailable, setMoreAvailable] = useState(false)
  const [loading, setLoading] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [snack, setSnack] = useState<{ open: boolean; msg: string; severity: 'success' | 'info' | 'warning' | 'error' }>({
    open: false,
    msg: '',
    severity: 'info',
  })
  const identityScope = useMemo(() => ({
    wallet: walletClientForPeerPay, chain: environment.chain, originator: adminOriginator, profile,
    storage: managers?.storageManager,
  }), [walletClientForPeerPay, environment.chain, adminOriginator, profile, managers?.storageManager])
  const currentIdentityScope = useRef<typeof identityScope | null>(null)
  useLayoutEffect(() => {
    currentIdentityScope.current = identityScope
    return () => { currentIdentityScope.current = null }
  }, [identityScope])
  const [identity, setIdentity] = useState<{ scope: typeof identityScope; key: string } | null>(null)
  const identityKey = identity?.scope === identityScope ? identity.key : ''
  // A storage refresh needs a new identity read and payment approval, but
  // it does not change ownership of the user's unsent recipient and amount.
  const draftIdentity = identity?.scope.wallet === identityScope.wallet &&
    identity.scope.chain === identityScope.chain && identity.scope.originator === identityScope.originator &&
    identity.scope.profile === identityScope.profile ? identity.key : ''
  const [copied, setCopied] = useState('')
  const [returnDraft, setReturnDraft] = useState<{ client: PeerPayClient; sender: string; amount: number }>()
  const draft = returnDraft?.client === peerPay ? returnDraft : undefined
  const tabParam = new URLSearchParams(location.search).get('tab')
  const activeTab = tabParam === 'receive' || tabParam === 'buy' ? tabParam : 'send'

  const syncTabToUrl = useCallback((nextTab: 'send' | 'receive' | 'buy') => {
    const params = new URLSearchParams(location.search)
    params.set('tab', nextTab)
    navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: true })
  }, [location.pathname, location.search, navigate])

  useEffect(() => {
    if (activeTab !== 'send') setReturnDraft(undefined)
  }, [activeTab])

  const refreshGeneration = useRef(0)
  const duringRefresh = useRef<IncomingPayment[]>()
  const currentClient = useRef(peerPay)
  const accepting = useRef<PaymentInbox>()
  const inReceive = activeTab === 'receive' && !!identityKey && (!profile || identityKey === profile)
  const showingInbox = useRef(false)
  const lastRead = useRef(0)
  const fetchPayments = useCallback(async () => {
    if (!peerPay || currentClient.current !== peerPay || !showingInbox.current ||
        duringRefresh.current || accepting.current === peerPay || document.hidden) return
    lastRead.current = Date.now()
    const generation = ++refreshGeneration.current
    const arrivals: IncomingPayment[] = []
    duringRefresh.current = arrivals
    setLoading(true)
    setSnack(s => ({ ...s, open: false }))
    try {
      const page = await peerPay.listForReview()
      if (generation === refreshGeneration.current) {
        setUnavailable(false)
        setPayments(mergeNotices(page.payments, arrivals))
        setNeedsDetails(page.needsDetails)
        setMoreAvailable(page.moreAvailable)
      }
    } catch {
      if (generation === refreshGeneration.current) {
        lastRead.current = 0
        setUnavailable(true)
      }
    } finally {
      if (generation === refreshGeneration.current) {
        duringRefresh.current = undefined
        setLoading(false)
      }
    }
  }, [peerPay, environment.messageBoxHost])

  useLayoutEffect(() => {
    currentClient.current = peerPay
    setPayments([])
    setNeedsDetails(0)
    setMoreAvailable(false)
    setUnavailable(!peerPay)
    setLoading(false)
    return () => {
      currentClient.current = null
      refreshGeneration.current++
      duringRefresh.current = undefined
    }
  }, [peerPay, environment.messageBoxHost])

  useLayoutEffect(() => {
    if (!inReceive || !peerPay) return undefined
    showingInbox.current = true
    const stop = watchReceiveInbox(fetchPayments, lastRead)
    return () => {
      stop()
      showingInbox.current = false
    }
  }, [inReceive, fetchPayments, peerPay])

  useEffect(() => {
    let mounted = true
    if (!peerPay) return undefined

    ; (async () => {
      try {
        await peerPay.initializeConnection()
        if (!mounted || currentClient.current !== peerPay) return
        await peerPay.listenForLivePayments({
          overrideHost: environment.messageBoxHost,
          onPayment: (payment) => {
            if (!mounted || currentClient.current !== peerPay) return
            duringRefresh.current?.push(payment)
            // A redelivery cannot replace the user's selection during acceptance.
            const busy = accepting.current === peerPay
            setPayments(prev => busy ? mergeNotices([payment], prev) : mergeNotices(prev, [payment]))
            if (!showingInbox.current) setSnack({ open: true, msg: 'Inbox updated', severity: 'info' })
          },
        })
      } catch {
        if (mounted) toast.info('Live updates unavailable. Use Refresh to check incoming payments.')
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

  // Never briefly offer an old notice as actionable while its stored
  // credit is being checked. A new list, socket delivery or wallet change
  // invalidates the previous review immediately.
  const [review, setReview] = useState<InboxReview & { source: IncomingPayment[]; client: PaymentInbox }>()
  const reviewed = review?.client === peerPay && review?.source === payments ? review : undefined
  useEffect(() => {
    const wallet = walletClientForPeerPay
    if (!peerPay || !inReceive || !payments.length || !(wallet instanceof Wallet)) return undefined
    const storage = wallet.storage
    let active = true
    const isCurrent = () => active && currentClient.current === peerPay && wallet.storage === storage &&
      wallet.identityKey === identityKey && wallet.chain === environment.chain
    void reviewIncomingPayments(payments, { storage, isCurrent }).then(result => {
      if (isCurrent()) setReview({ ...result, source: payments, client: peerPay })
    })
    return () => { active = false }
  }, [inReceive, peerPay, payments, walletClientForPeerPay, identityKey, environment.chain])

  const copy = async (value: string) => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      setCopied(value)
      window.setTimeout(() => setCopied(''), 1800)
    } catch {
      setSnack({ open: true, msg: 'Copy failed. Select the identity key and copy it manually.', severity: 'warning' })
    }
  }

  return (
    <Container maxWidth="md">
      <Box sx={{ minHeight: '100vh', py: 5 }}>
        <Typography component="h1" variant="h4" sx={{ mb: 0.5 }}>
          Payments
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          Send to an identity, receive pending payments, or add sats.
        </Typography>

        <Paper elevation={2} sx={{ mb: 3 }}>
          <Tabs
            aria-label="Payment actions"
            sx={{ '& .MuiTab-root': { minWidth: 'min-content', flexBasis: 'auto', px: 0.5, textTransform: 'none' } }}
            value={activeTab}
            onChange={(_, value) => {
              const nextTab = value as 'send' | 'receive' | 'buy'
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
                key={JSON.stringify([environment.chain, profile ?? draftIdentity])}
                peerPay={peerPay}
                messageBoxHost={environment.messageBoxHost}
                onSent={() => setReturnDraft(undefined)}
                walletClient={walletClientForPeerPay} senderIdentity={identityKey} chain={environment.chain} adminOriginator={adminOriginator}
                defaultRecipient={draft?.sender ?? defaultRecipient}
                amountToReturn={draft?.amount}
                identityClient={identityClient}
              />
            ) : activeTab === 'receive' ? (
              <ReceivePanel identityKey={identityKey} link={receivingLink(identityKey, environment.chain)} onCopy={copy} copied={copied} />
            ) : (
              <BuyPanel wallet={walletClientForPeerPay} satoshisPerUSD={rates?.satoshisPerUSD} />
            )}
          </Box>
        </Paper>

        {/* Keep the result of an in-flight acceptance when switching tabs. */}
        <div hidden={activeTab !== 'receive'}>
          <PaymentList
            key={JSON.stringify([environment.chain, profile ?? draftIdentity])}
            receiptOwner={profile ?? draftIdentity}
            walletRecordScope={identityScope}
            walletRecordReady={walletClientForPeerPay instanceof Wallet && !!identityKey &&
              (!profile || profile === identityKey) && walletClientForPeerPay.identityKey === identityKey &&
              walletClientForPeerPay.chain === environment.chain &&
              walletClientForPeerPay.storage === identityScope.storage}
            payments={inReceive ? reviewed?.pending ?? [] : []}
            needsDetails={needsDetails}
            moreAvailable={moreAvailable}
            credited={reviewed?.credited ?? []}
            unchecked={reviewed?.uncertain ?? []}
            onRefresh={fetchPayments}
            onCheckReceipt={attempt => {
              const wallet = walletClientForPeerPay
              if (accepting.current) throw new Error('A payment is being checked.')
              if (!(wallet instanceof Wallet) || currentIdentityScope.current !== identityScope ||
                  !identityKey || (profile && profile !== identityKey) || activeTab !== 'receive' ||
                  wallet.storage !== identityScope.storage || wallet.chain !== environment.chain) {
                throw new Error('Check the active wallet before receiving.')
              }
              const storage = wallet.storage
              return verifyReceiptAttempt({
                storage,
                isCurrent: () => currentIdentityScope.current === identityScope && wallet.storage === storage &&
                  wallet.identityKey === identityKey && wallet.chain === environment.chain
              }, identityKey, attempt)
            }}
            onAccept={payment => {
              // A concurrent receipt may already be writing. Other route
              // guards stop before acceptance and are definite no-imports.
              if (peerPay && accepting.current === peerPay) throw new Error('A payment is being checked.')
              if (!peerPay || currentClient.current !== peerPay || duringRefresh.current ||
                  !showingInbox.current) throw new PaymentNotImported('The receiving wallet changed.')
              const wallet = walletClientForPeerPay
              if (!(wallet instanceof Wallet) || !identityKey || (profile && profile !== identityKey)) {
                throw new PaymentNotImported('Check the active wallet before receiving.')
              }
              const storage = wallet.storage
              accepting.current = peerPay
              return receivePayment(peerPay, payment, {
                storage,
                isCurrent: () => currentClient.current === peerPay && wallet.storage === storage &&
                  wallet.identityKey === identityKey && wallet.chain === environment.chain
              }).finally(() => {
                if (accepting.current === peerPay) accepting.current = undefined
              })
            }}
            peerPay={peerPay}
            chain={environment.chain}
            unavailable={unavailable || !peerPay || !identityKey || Boolean(profile && profile !== identityKey)}
            onSendBack={(payment) => {
              if (!peerPay || currentClient.current !== peerPay) return
              setReturnDraft({ client: peerPay, sender: payment.sender, amount: payment.token.amount })
              syncTabToUrl('send')
            }}
            loading={loading || Boolean(peerPay && inReceive && payments.length && !reviewed)}
            identityClient={identityClient}
          />
        </div>

        <Snackbar
          open={snack.open}
          autoHideDuration={3500}
          onClose={() => setSnack((s) => ({ ...s, open: false }))}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        >
          <Alert severity={snack.severity} onClose={() => setSnack((s) => ({ ...s, open: false }))} variant="filled" sx={{ width: '100%', '& .MuiIconButton-root': { minWidth: 44, minHeight: 44 } }}>
            {snack.msg}
          </Alert>
        </Snackbar>
      </Box>
    </Container>
  )
}
