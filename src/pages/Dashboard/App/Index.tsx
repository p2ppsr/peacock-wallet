import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Grid,
  Typography,
  IconButton,
} from '@mui/material'
import CheckIcon from '@mui/icons-material/Check'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import OpenInNewIcon from '@mui/icons-material/OpenInNew'
import { useLocation, useNavigate, useParams } from 'react-router-dom'

import { WalletContext } from '../../../WalletContext'
import { walletStorageTargetId } from '../../../walletStorageConfig'
import { PAGE_SIZE, readAppActivity } from './appActivity'
import { DEFAULT_APP_ICON } from '../../../constants/popularApps'
import PageHeader from '../../../components/PageHeader'
import RecentActions from '../../../components/RecentActions'
import AccessAtAGlance from '../../../components/AccessAtAGlance'
import fetchAndCacheAppData from '../../../utils/fetchAndCacheAppData'
import { openUrl } from '../../../utils/openUrl'

interface LocationState {
  domain?: string
  appName?: string
  iconImageUrl?: string
}

const App: React.FC = () => {
  const { state } = useLocation()
  const { '*': routeDomain } = useParams()
  const { domain, appName, iconImageUrl } = (state || {}) as LocationState
  const lastDomain = sessionStorage.getItem('lastAppDomain')
  const appDomain = domain || routeDomain || lastDomain || 'unknown.com'
  const sameApp = appDomain === lastDomain
  return <AppPage key={appDomain} domain={appDomain}
    appName={appName || (sameApp && sessionStorage.getItem('lastAppName')) || appDomain}
    iconImageUrl={iconImageUrl || (sameApp && sessionStorage.getItem('lastAppIcon')) || DEFAULT_APP_ICON}
  />
}

function AppPage({ domain: appDomain, appName: initialName, iconImageUrl }: Required<LocationState>) {
  const navigate = useNavigate()
  const { managers, adminOriginator, network, activeProfile, walletDataIdentity,
    storageConfig, storageOperation } = useContext(WalletContext)
  const [appName, setAppName] = useState(initialName)
  const [appIcon, setAppIcon] = useState(iconImageUrl)
  const [copied, setCopied] = useState(false)

  // Do not reuse the former domain-only cache across wallets. A context
  // change must hide even the last good result before the next effect runs.
  const primary = walletStorageTargetId(storageConfig.primary)
  const switching = storageConfig.pendingOperation?.kind === 'set-primary' ||
    (storageOperation?.busy && storageOperation.kind === 'set-primary')
  const profile = activeProfile?.identityKey
  const scope = useMemo(() => ({
    reader: managers?.permissionsManager, storage: managers?.storageManager,
    wallet: managers?.wallet, adminOriginator, network, profile, walletDataIdentity, primary, switching,
  }), [managers?.permissionsManager, managers?.storageManager, managers?.wallet,
    adminOriginator, network, profile, walletDataIdentity, primary, switching])

  type Activity = Awaited<ReturnType<typeof readAppActivity>>
  const [history, setHistory] = useState<{
    scope: typeof scope
    data?: Activity
    loading: boolean
    error?: string
  }>()
  const current = history?.scope === scope ? history : undefined
  const request = useRef<AbortController>()
  const load = useCallback(async (limit: number) => {
    request.current?.abort()
    request.current = new AbortController()
    const { signal } = request.current
    setHistory(last => ({ scope, loading: true, data: last?.scope === scope ? last.data : undefined }))
    try {
      if (!scope.reader || !scope.adminOriginator || scope.switching ||
          (scope.profile && scope.profile !== scope.walletDataIdentity)) {
        throw new Error('Wallet unavailable.')
      }
      const data = await readAppActivity(scope.reader, scope.adminOriginator, appDomain, limit, signal)
      if (!signal.aborted) setHistory({ scope, data, loading: false })
    } catch {
      if (signal.aborted) return
      setHistory(last => ({
        scope, data: last?.scope === scope ? last.data : undefined, loading: false,
        error: last?.scope === scope && last.data?.actions.length
          ? 'Couldn’t refresh. Showing earlier activity for this wallet. Try Refresh.'
          : 'Couldn’t load activity. Try Refresh.',
      }))
    }
  }, [appDomain, scope])

  useEffect(() => {
    void load(PAGE_SIZE)
    return () => request.current?.abort()
  }, [load])

  /* ---------- Derived values ------------------------------------ */
  const url = useMemo(
    () => (appDomain.startsWith('http') ? appDomain : `https://${appDomain}`),
    [appDomain],
  )

  const manageAppPath = useMemo(
    () => `/dashboard/manage-app/${encodeURIComponent(appDomain)}`,
    [appDomain],
  )

  /* ---------- Persist router state ------------------------------ */
  useEffect(() => {
    sessionStorage.setItem('lastAppDomain', appDomain)
    sessionStorage.setItem('lastAppName', appName)
    sessionStorage.setItem('lastAppIcon', appIcon)
  }, [appDomain, appName, appIcon])

  /* ---------- Clipboard helper ---------------------------------- */
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } finally {
      setTimeout(() => setCopied(false), 2_000)
    }
  }

  useEffect(() => {
    if (initialName === appDomain || iconImageUrl === DEFAULT_APP_ICON) {
      void fetchAndCacheAppData(appDomain, setAppIcon, setAppName, DEFAULT_APP_ICON)
    }
  }, [appDomain, initialName, iconImageUrl])

  const visible = current?.data?.actions.length || 0
  /* ---------- Render -------------------------------------------- */
  return (
    <Grid container direction="column" spacing={3} sx={{ maxWidth: '100%' }}>
      {/* Header */}
      <Grid item xs={12} sx={{
        overflowWrap: 'anywhere',
        '& h1': { fontSize: { xs: 'clamp(1rem, 6vw, 2rem)', sm: '2rem', md: '2.7rem' } },
        '& .MuiIconButton-root': { mr: 0, p: 0.5, minHeight: 44, minWidth: 44 },
      }}>
        <PageHeader
          title={appName}
          subheading={
            <Typography variant="caption" color="textSecondary">
              {url}
              <IconButton aria-label="Copy app address" size="small" onClick={handleCopy} disabled={copied}>
                {copied ? (
                  <CheckIcon fontSize="small" />
                ) : (
                  <ContentCopyIcon fontSize="small" />
                )}
              </IconButton>
            </Typography>
          }
          icon={appIcon}
          buttonTitle="Launch"
          buttonIcon={<OpenInNewIcon />}
          onClick={() => void openUrl(url)}
          showSecondaryButton
          secondaryButtonTitle="Manage App"
          secondaryButtonVariant="text"
          secondaryButtonSize="medium"
          onSecondaryClick={() => navigate(manageAppPath)}
        />
      </Grid>

      {/* Body */}
      <Grid item xs={12}>
        <Grid container spacing={3}>
          {/* Recent actions */}
          <Grid item lg={6} md={6} xs={12}>
            <RecentActions
              loading={current?.loading ?? true}
              error={current?.error}
              appActions={current?.data?.actions ?? []}
              allActionsShown={current?.data?.allShown}
              onLoadMore={() => void load(visible + PAGE_SIZE)}
              onRefresh={() => void load(Math.max(visible, PAGE_SIZE))}
            />
          </Grid>

          {/* Access at a Glance */}
          <Grid item lg={6} md={6} xs={12}>
            <AccessAtAGlance originator={appDomain} />
          </Grid>
        </Grid>
      </Grid>
    </Grid>
  )
}

export default App
