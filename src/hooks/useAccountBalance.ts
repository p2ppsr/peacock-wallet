import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WalletContext } from '../WalletContext'
import { loadAccountBalance } from '../utils/loadAccountBalance'
import { WALLET_BALANCE_UPDATED_EVENT } from '../walletBalanceEvents'
import { balanceActivity, subscribeToBalanceActivity } from '../walletBalanceActivity'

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
  const activity = useSyncExternalStore(subscribeToBalanceActivity, () => balanceActivity(wallet))
  const [observed, setObserved] = useState(activity)
  const waiting = activity.pending > 0 && !activity.delayed
  const refreshAgainRef = useRef(false)
  const previousWalletRef = useRef(wallet)
  const lastFetchAtRef = useRef(0)
  const generationRef = useRef(0)
  const fetchingRef = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (switching || interrupted || waiting || !enabled || !wallet || !adminOriginator || activity !== balanceActivity(wallet)) {
      setLoading(false)
      return
    }
    if (fetchingRef.current) return
    fetchingRef.current = true
    setLoading(true)
    const generation = ++generationRef.current
    const startedDuring = requestState.current
    lastFetchAtRef.current = Date.now()

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The storage balance operation returns a satoshi total without paging
      // every output. In particular, an empty page cannot start an endless
      // listOutputs loop when a reported count is stale or inconsistent.
      const nextBalance = await Promise.race([
        loadAccountBalance(wallet, adminOriginator),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Balance check timed out')), 15_000)
        })
      ])
      if (generation !== generationRef.current || refreshAgainRef.current || activity !== balanceActivity(wallet)) return
      setObserved(activity)
      if (!activity.pending && !startedDuring.open && startedDuring === requestState.current) setLastIdleBalance(nextBalance)
      setBalanceOwner(wallet)
      setBalance(nextBalance)
      setError('')
    } catch {
      if (generation === generationRef.current && activity === balanceActivity(wallet)) {
        setObserved(activity)
        setError('Could not refresh the balance. Try again.')
      }
      // Keep the last known balance for this profile on error.
    } finally {
      clearTimeout(timer)
      if (generation === generationRef.current) {
        fetchingRef.current = false
        setLoading(false)
        if (refreshAgainRef.current) {
          refreshAgainRef.current = false
          void refresh()
        }
      }
    }
  }, [enabled, wallet, adminOriginator, switching, interrupted, managers?.storageManager, waiting, activity])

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
  const updating = enabled && !!wallet && !!adminOriginator && !switching && !interrupted && (waiting || observed !== activity)
  const status = switching || interrupted
    ? (switching ? 'Checking wallet locations…' : 'Reopen Peacock to verify your wallet location.')
    : updating ? ''
    : activity.delayed && !error ? 'An unfinished request may still reserve funds.'
    : loading && !requestOpen && !error
    ? 'Still checking…'
    : balanceStatus(visibleBalance, lastIdleBalance, requestOpen, Boolean(error))
  return { balance: visibleBalance, loading, error: updating ? '' : error, refresh, status, updating, delayed: activity.delayed, paused: switching || interrupted }
}

/** A storage observation can establish availability, but cannot identify a particular reservation. */
export function balanceStatus(available: number | null, previous: number | null, requestOpen: boolean, failed: boolean): string {
  if (available === null) return ''
  if (failed) return 'Last checked amount. Refresh to check again.'
  if (!requestOpen) return ''
  const lastAmount = previous !== null && previous > available ? `Previously available: ${previous.toLocaleString()} sats. ` : ''
  return lastAmount + 'An open request may temporarily reserve funds.'
}
