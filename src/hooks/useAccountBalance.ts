import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { WalletContext } from '../WalletContext'
import { loadAccountBalance } from '../utils/loadAccountBalance'
import { WALLET_BALANCE_UPDATED_EVENT } from '../walletBalanceEvents'

const MIN_FOCUS_REFRESH_MS = 5_000

/**
 * Spendable balance of the default basket, in satoshis.
 *
 * Fetches in the background and revalidates on window focus (throttled).
 * Pass `enabled: false` to skip fetching entirely (e.g. when another mounted
 * component such as the sidebar already shows the balance).
 */
export function useAccountBalance(enabled: boolean = true) {
  const { managers, adminOriginator, spendingRequests, groupPermissionRequests, storageOperation, storageConfig } = useContext(WalletContext)
  const switching = storageOperation.kind === 'set-primary' && storageOperation.busy
  const interrupted = storageConfig.pendingOperation?.kind === 'set-primary' && !switching
  const requestOpen = Boolean(spendingRequests?.length || groupPermissionRequests?.length)
  const wallet = managers?.wallet
  const requestState = useRef({ open: requestOpen })
  const [balance, setBalance] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [balanceOwner, setBalanceOwner] = useState(wallet)
  const [lastIdleBalance, setLastIdleBalance] = useState<number | null>(null)
  const refreshAgainRef = useRef(false)
  const previousWalletRef = useRef(wallet)
  const lastFetchAtRef = useRef(0)
  const generationRef = useRef(0)
  const fetchingRef = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (switching || interrupted || !enabled || !wallet || !adminOriginator) {
      setLoading(false)
      return
    }
    if (fetchingRef.current) return
    fetchingRef.current = true
    setLoading(true)
    const generation = ++generationRef.current
    const startedDuring = requestState.current
    lastFetchAtRef.current = Date.now()

    try {
      // The storage balance operation returns a satoshi total without paging
      // every output. In particular, an empty page cannot start an endless
      // listOutputs loop when a reported count is stale or inconsistent.
      const nextBalance = await loadAccountBalance(wallet, adminOriginator)
      if (generation !== generationRef.current || refreshAgainRef.current) return
      if (!startedDuring.open && startedDuring === requestState.current) setLastIdleBalance(nextBalance)
      setBalanceOwner(wallet)
      setBalance(nextBalance)
      setError('')
    } catch {
      if (generation === generationRef.current) setError('Could not refresh the balance. Try again.')
      // Keep the last known balance for this profile on error.
    } finally {
      if (generation === generationRef.current) {
        fetchingRef.current = false
        setLoading(false)
        if (refreshAgainRef.current) {
          refreshAgainRef.current = false
          void refresh()
        }
      }
    }
  }, [enabled, wallet, adminOriginator, switching, interrupted, managers?.storageManager])

  useEffect(() => {
    if (previousWalletRef.current !== wallet) {
      previousWalletRef.current = wallet
      setLastIdleBalance(null)
      setBalance(null)
      setError('')
      setLoading(true)
    }
    refresh()
    return () => {
      generationRef.current += 1
      fetchingRef.current = false
      refreshAgainRef.current = false
    }
  }, [refresh])

  useEffect(() => {
    if (!enabled) return undefined
    const onFocus = () => {
      if (Date.now() - lastFetchAtRef.current < MIN_FOCUS_REFRESH_MS) return
      refresh()
    }
    const onWalletWrite = () => {
      if (fetchingRef.current) refreshAgainRef.current = true
      else void refresh()
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener(WALLET_BALANCE_UPDATED_EVENT, onWalletWrite)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener(WALLET_BALANCE_UPDATED_EVENT, onWalletWrite)
    }
  }, [enabled, refresh])

  useEffect(() => {
    if (requestState.current.open !== requestOpen) {
      requestState.current = { open: requestOpen }
      if (fetchingRef.current) refreshAgainRef.current = true
      else void refresh()
    }
  }, [requestOpen, refresh])

  const visibleBalance = balanceOwner === wallet ? balance : null
  const status = switching || interrupted
    ? (switching ? 'Checking wallet locations…' : 'Reopen Peacock to verify your wallet location.')
    : loading && !requestOpen && !error
    ? 'Still checking…'
    : balanceStatus(visibleBalance, lastIdleBalance, requestOpen, Boolean(error))
  return { balance: visibleBalance, loading, error, refresh, status, paused: switching || interrupted }
}

/** A storage observation can establish availability, but cannot identify a particular reservation. */
export function balanceStatus(available: number | null, previous: number | null, requestOpen: boolean, failed: boolean): string {
  if (available === null) return ''
  if (failed) return 'Last checked amount. Refresh to check again.'
  if (!requestOpen) return ''
  const lastAmount = previous !== null && previous > available ? `Previously available: ${previous.toLocaleString()} sats. ` : ''
  return lastAmount + 'An open request may temporarily reserve funds.'
}
