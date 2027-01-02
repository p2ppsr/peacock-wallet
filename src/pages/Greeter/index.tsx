import {
  Alert,
  Box,
  Button,
  Checkbox,
  Collapse,
  Container,
  FormControlLabel,
  IconButton,
  Link,
  Paper,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { CloseRounded, ExpandLessRounded, ExpandMoreRounded } from '@mui/icons-material'
import { useContext, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { InactiveWalletLocationError } from '../../walletLocationError'
import { PrivateKey, Utils } from '@bsv/sdk'
import { Mnemonic } from '@bsv/sdk/compat'
import { PrivilegedKeyManager } from '@bsv/wallet-toolbox-client'
import AppLogo from '../../components/AppLogo'
import { PEACOCK_PRIVACY_POLICY_URL } from '../../components/PrivacyDiagnosticsSettings'
import { openUrl } from '../../utils/openUrl'
import NetworkEnvironmentSelector from '../../components/NetworkEnvironmentSelector'
import PageLoading from '../../components/PageLoading'
import { permissionActionColors } from '../../components/Theme'
import { UserContext } from '../../UserContext'
import { WalletContext } from '../../WalletContext'
import { readCredential, savedAccess, type KeyType } from './access'

type PendingApp = {
  name?: string
  Originator?: string
  redirected_from?: string
  message?: string
  custom_message?: string
}

type Draft = { type: KeyType; generated: boolean; value: string }

const Greeter = () => {
  const { environment, managers, walletHydrating, walletStartupError } = useContext(WalletContext)
  const { appName, pageLoaded } = useContext(UserContext)
  const navigate = useNavigate()
  const walletManager = managers?.walletManager
  const [appInfo, setAppInfo] = useState<PendingApp | null>(null)
  const [draft, setDraft] = useState<Draft>()
  const [visible, setVisible] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const [backedUp, setBackedUp] = useState(false)
  const [loading, setLoading] = useState(false)
  const [networkOpen, setNetworkOpen] = useState(false)
  const [error, setError] = useState('')
  const [access, setAccess] = useState<ReturnType<typeof savedAccess>>()
  const busy = useRef(false)
  const title = useRef<HTMLHeadingElement>(null)
  const network =
    environment.name === 'teratestnet' ? 'TerraTestNet · Test funds only' : 'Mainnet · Real funds'

  const appOrigin = useMemo(() => {
    const source = appInfo?.Originator ?? appInfo?.redirected_from ?? ''
    if (!source) return ''
    try {
      return new URL(source).host
    } catch {
      return source
    }
  }, [appInfo])

  useEffect(() => {
    const syncAppInfo = () => {
      try {
        const stored = sessionStorage.getItem('appinfo')
        setAppInfo(stored ? (JSON.parse(stored) as PendingApp) : null)
      } catch {
        setAppInfo(null)
      }
    }
    syncAppInfo()
    const hide = () => setVisible(false)
    const handleVisibility = () => {
      if (document.hidden) hide()
      else syncAppInfo()
    }
    window.addEventListener('focus', syncAppInfo)
    window.addEventListener('blur', hide)
    window.addEventListener('pagehide', hide)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('focus', syncAppInfo)
      window.removeEventListener('blur', hide)
      window.removeEventListener('pagehide', hide)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  useEffect(() => {
    if (walletHydrating || !pageLoaded) return
    if (walletManager?.authenticated && !busy.current) {
      navigate('/dashboard/home', { replace: true })
      return
    }
    try {
      setAccess(savedAccess())
    } catch {
      setError('Peacock can’t check the wallet saved on this device. Reopen the app before continuing.')
    }
  }, [walletHydrating, pageLoaded, navigate, walletManager])

  useEffect(() => {
    title.current?.focus()
  }, [draft?.type, draft?.generated])

  const changeStep = (next?: Draft) => {
    setError('')
    setVisible(false)
    setReviewed(false)
    setBackedUp(false)
    setNetworkOpen(false)
    setDraft(next)
  }

  const create = (type: KeyType) => {
    try {
      const value = type === 'phrase' ? Mnemonic.fromRandom(128).toString() : PrivateKey.fromRandom().toHex()
      changeStep({ type, generated: true, value })
    } catch {
      setError('Couldn’t create a wallet. Try again.')
    }
  }

  const requiresBackup = draft?.generated || access?.present
  const ready = draft?.value.trim() && (!requiresBackup || backedUp) && (!draft.generated || reviewed)
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!draft || !ready || !access || busy.current) return
    setVisible(false)
    if (!walletManager) {
      setError('Peacock is still starting. Try again in a moment.')
      return
    }
    let key
    try {
      key = readCredential(draft.type, draft.value)
    } catch {
      setError(
        draft.type === 'hex'
          ? 'Enter a valid 64-character hex key using only 0–9 and A–F.'
          : 'Check the spelling and order of the words in your recovery phrase.'
      )
      return
    }
    busy.current = true
    setLoading(true)
    setError('')
    try {
      if (!access.unchanged()) {
        setError('Your saved wallet or network changed. Reopen Peacock to use the latest copy.')
        return
      }
      await walletManager.providePrimaryKey(key.keyBytes)
      // The second input may already exist after an interrupted or failed attempt.
      if (!walletManager.authenticated) {
        await walletManager.providePrivilegedKeyManager(
          new PrivilegedKeyManager(async () => {
            throw new Error('Privileged operations are not supported with this wallet.')
          })
        )
      }
      if (!walletManager.authenticated) throw new Error('Not authenticated')
      try {
        access.save(key, Utils.toBase64(walletManager.saveSnapshot()))
      } catch {
        // A previous sign-in may still be saved. Never show its backup for
        // a different active wallet, or log out and erase the previous copy.
        walletManager.destroy()
        setError('Couldn’t save this sign-in. Keep your offline backup. Check device storage and try again.')
        return
      }
      navigate('/dashboard/home', { replace: true })
    } catch (error) {
      setError(
        error instanceof InactiveWalletLocationError
          ? error.message
          : 'Couldn’t open this wallet. Check your connection and try again. Your sign-in wasn’t saved.'
      )
    } finally {
      busy.current = false
      setLoading(false)
    }
  }

  const clearPendingApp = () => {
    try {
      sessionStorage.removeItem('appinfo')
    } catch {
      /* best effort */
    }
    setAppInfo(null)
  }

  if (!pageLoaded || walletHydrating || (!access && !error)) return <PageLoading />
  const credential = draft?.type === 'hex' ? 'hex key' : 'recovery phrase'
  const label = draft?.type === 'hex' ? 'Hex key' : 'Recovery phrase'
  const importing = !draft?.generated
  const otherType = draft?.type === 'hex' ? 'phrase' : 'hex'
  return (
    <Container maxWidth="sm" sx={{ minHeight: '100vh', display: 'flex', alignItems: 'center', py: 3 }}>
      <Paper
        elevation={0}
        sx={{
          ...permissionActionColors,
          width: '100%',
          minWidth: 0,
          p: { xs: 2, sm: 4 },
          overflowWrap: 'anywhere',
          '& .MuiButton-root': { minHeight: 44, px: 1.5, whiteSpace: 'normal' },
          '& .MuiButton-contained.Mui-disabled': {
            backgroundImage: 'none',
            bgcolor: 'action.disabledBackground',
            color: 'text.secondary',
            boxShadow: 'none'
          },
          '& .MuiButton-text, & .MuiLink-root': { color: 'text.primary', textDecoration: 'underline' },
          '& .MuiLink-root:focus-visible, & .MuiCheckbox-root.Mui-focusVisible': {
            outline: '2px solid currentColor',
            outlineOffset: 2
          }
        }}
      >
        <Stack spacing={2}>
          <Stack alignItems="center" textAlign="center" spacing={1}>
            {!draft && <AppLogo rotate={false} size={64} />}
            <Typography ref={title} component="h1" variant="h3" tabIndex={-1} sx={{ outline: 'none' }}>
              {!draft ? appName : importing ? 'Open your wallet' : 'Back up your ' + credential}
            </Typography>
            <Typography fontWeight={600}>{network}</Typography>
            {!draft && (
              <Button
                aria-expanded={networkOpen}
                aria-controls={networkOpen ? 'greeter-networks' : undefined}
                endIcon={networkOpen ? <ExpandLessRounded /> : <ExpandMoreRounded />}
                onClick={() => setNetworkOpen((open) => !open)}
              >
                Change network
              </Button>
            )}
          </Stack>

          <Collapse in={networkOpen} unmountOnExit>
            <Box id="greeter-networks">
              <NetworkEnvironmentSelector compact />
            </Box>
          </Collapse>

          {appInfo && (
            <Alert
              variant="outlined"
              severity="info"
              action={
                <IconButton aria-label="Cancel app connection" onClick={clearPendingApp}>
                  <CloseRounded />
                </IconButton>
              }
            >
              <Typography fontWeight={700}>{appInfo.name ?? 'An app'} wants to connect</Typography>
              {appOrigin && <Typography variant="body2">Origin: {appOrigin}</Typography>}
              {(appInfo.custom_message ?? appInfo.message) && (
                <Typography variant="body2">{appInfo.custom_message ?? appInfo.message}</Typography>
              )}
              <Typography variant="body2">
                Opening your wallet does not grant access. You’ll review the request next.
              </Typography>
            </Alert>
          )}

          {!draft ? (
            <>
              {error && (
                <Alert variant="outlined" severity="error">
                  {error}
                </Alert>
              )}
              {(access?.present || walletStartupError) && (
                <Alert variant="outlined" severity="warning">
                  {walletStartupError ||
                    'Peacock couldn’t verify the saved sign-in. Check your backup before restoring access.'}
                </Alert>
              )}
              {access?.present || walletStartupError ? (
                walletStartupError && (
                  <Button variant="contained" onClick={() => window.location.reload()}>
                    Try again
                  </Button>
                )
              ) : (
                <Button variant="contained" disabled={!access} onClick={() => create('phrase')}>
                  Create a wallet
                </Button>
              )}
              <Button
                variant="outlined"
                disabled={!access}
                onClick={() => changeStep({ type: 'phrase', generated: false, value: '' })}
              >
                Use a recovery phrase or key
              </Button>
              <Box sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 2, textAlign: 'center' }}>
                <Typography variant="body2" color="text.secondary">
                  Your phrase or key opens the wallet. For saved records, restore your data file first.
                </Typography>
                <Button onClick={() => navigate('/recovery/wallet-data')} fullWidth>
                  Restore wallet data file
                </Button>
              </Box>
            </>
          ) : (
            <Stack component="form" spacing={2} onSubmit={handleSubmit}>
              {importing ? (
                <Box>
                  <Typography component="label" htmlFor="wallet-entry" fontWeight={600}>
                    {label}
                  </Typography>
                  <TextField
                    id="wallet-entry"
                    value={draft.value}
                    type={visible ? 'text' : 'password'}
                    autoComplete="off"
                    fullWidth
                    disabled={loading}
                    slotProps={{
                      htmlInput: { spellCheck: false, autoCorrect: 'off', autoCapitalize: 'none' }
                    }}
                    onPaste={(event) => {
                      if (draft.type !== 'phrase' || !(event.target instanceof HTMLInputElement)) return
                      // Password fields strip line breaks, which would join words on paste.
                      event.preventDefault()
                      const field = event.target
                      const pasted = event.clipboardData.getData('text').replace(/\s+/g, ' ')
                      field.setRangeText(pasted, field.selectionStart ?? 0, field.selectionEnd ?? 0, 'end')
                      setDraft({ ...draft, value: field.value })
                      setError('')
                    }}
                    onChange={(event) => {
                      setDraft({ ...draft, value: event.target.value })
                      setError('')
                    }}
                    helperText={
                      draft.type === 'phrase'
                        ? 'Enter your words in order, separated by spaces.'
                        : 'Enter all 64 characters.'
                    }
                  />
                </Box>
              ) : (
                <>
                  <Typography>Write down your {credential} in private. Never share it.</Typography>
                  <Box
                    sx={{
                      p: 2,
                      bgcolor: 'action.hover',
                      borderRadius: 1,
                      textAlign: 'center',
                      userSelect: 'text'
                    }}
                  >
                    {visible ? draft.value : label + ' hidden'}
                  </Box>
                </>
              )}
              <Button
                variant="outlined"
                disabled={loading || !draft.value}
                onClick={() => {
                  setVisible(!visible)
                  setReviewed(true)
                }}
              >
                {visible ? 'Hide ' : 'Show '}
                {credential}
              </Button>
              {importing && (
                <Button
                  disabled={loading}
                  onClick={() => changeStep({ type: otherType, generated: false, value: '' })}
                >
                  {draft.type === 'hex' ? 'Use a recovery phrase instead' : 'Use a hex key instead'}
                </Button>
              )}
              {!importing && !reviewed && (
                <Button disabled={loading} onClick={() => create(otherType)}>
                  {draft.type === 'hex'
                    ? 'Create with a recovery phrase instead'
                    : 'Create with a hex key instead'}
                </Button>
              )}
              <Typography variant="body2">
                {access?.present
                  ? 'This replaces the saved sign-in for this network. You’ll need the previous phrase or key to open that wallet again.'
                  : 'Save to reopen on this device without entering your ' + credential + '.'}{' '}
                Anyone using your device profile can open it.
              </Typography>
              {requiresBackup && (
                <FormControlLabel
                  control={
                    <Checkbox checked={backedUp} onChange={(event) => setBackedUp(event.target.checked)} />
                  }
                  disabled={loading || (draft.generated && !reviewed)}
                  label={
                    draft.generated
                      ? 'I saved my ' + credential + ' offline'
                      : 'I backed up the previous wallet’s phrase or key'
                  }
                />
              )}
              {error && (
                <Alert variant="outlined" severity="error">
                  {error}
                </Alert>
              )}
              <Button variant="contained" type="submit" disabled={loading || !ready}>
                {loading
                  ? 'Opening wallet…'
                  : access?.present
                    ? 'Replace sign-in and open'
                    : 'Save and open wallet'}
              </Button>
              <Button disabled={loading} onClick={() => changeStep()}>
                {importing ? 'Back' : 'Discard and go back'}
              </Button>
            </Stack>
          )}

          <Link
            href={PEACOCK_PRIVACY_POLICY_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault()
              void openUrl(PEACOCK_PRIVACY_POLICY_URL)
            }}
            sx={{ alignSelf: 'center', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}
          >
            Privacy information
          </Link>
        </Stack>
      </Paper>
    </Container>
  )
}

export default Greeter
