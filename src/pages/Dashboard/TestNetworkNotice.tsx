import { useContext } from 'react'
import { Alert } from '@mui/material'
import { WalletContext } from '../../WalletContext'

export default function TestNetworkNotice({ menuOpen }: { menuOpen: boolean }) {
  const { environment } = useContext(WalletContext)
  if (environment.name === 'mainnet') return null

  return (
    <Alert
      role="status"
      severity="warning"
      sx={(theme) => ({
        // The Paper gradient would otherwise cover the warning's background.
        backgroundImage: 'none',
        bgcolor: theme.palette.mode === 'dark' ? '#392B12' : '#FFF2CD',
        color: theme.palette.mode === 'dark' ? '#FFE1A2' : '#513400',
        borderRadius: 0,
        boxShadow: 'none',
        alignItems: 'center',
        minWidth: 0,
        // Leave room for the navigation button when the drawer is collapsed.
        pl: menuOpen ? 2 : 8,
        minHeight: menuOpen ? 48 : 64,
        '& .MuiAlert-icon': { color: 'inherit', opacity: 1 },
        '& .MuiAlert-message': { flex: 1, minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }
      })}
    >
      TerraTestNet · Test funds only. These funds have no real value.
    </Alert>
  )
}
