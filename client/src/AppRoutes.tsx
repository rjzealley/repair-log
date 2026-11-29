import { useEffect } from 'react'
import { Route, Routes, useMatch, useNavigate } from 'react-router-dom'
import type { ApiFetch } from './types'
import { useRepairData } from './hooks/useRepairData'
import { DashboardPage } from './pages/DashboardPage'
import { RepairLogPage } from './pages/RepairLogPage'
import { AdminPage } from './pages/AdminPage'

interface Props {
  isSignedIn: boolean
  isAdmin: boolean
  apiFetch: ApiFetch
}

export function AppRoutes({ isSignedIn, isAdmin, apiFetch }: Props) {
  const data = useRepairData(apiFetch)
  const navigate = useNavigate()
  const isDashboard = useMatch('/')
  const isRepairs = useMatch('/repairs')
  const isAdminPage = useMatch('/admin')
  const pageTitle = isDashboard ? 'Dashboard' : isRepairs ? 'Repairs' : isAdminPage ? 'Admin' : null

  useEffect(() => {
    document.title = `Northallerton Repair Café${pageTitle ? ` - ${pageTitle}` : ''}`
  }, [pageTitle])

  return (
    <>
      {(isDashboard || isRepairs) && (
        <div className="page-heading">
          <h1>{isDashboard ? 'Dashboard' : 'Repair Log'}</h1>
          <p>{isDashboard ? 'Summary of repair activity.' : 'Issues tracked by event, source, section, and venue.'}</p>
        </div>
      )}
      {(isDashboard || isRepairs) && data.loading && <p className="status">Loading repairs...</p>}
      {(isDashboard || isRepairs) && !data.loading && data.error && <p className="status error" role="alert">{data.error}</p>}
      <Routes>
        <Route path="/" element={<DashboardPage data={data} isSignedIn={isSignedIn} apiFetch={apiFetch} />} />
        <Route path="/repairs" element={<RepairLogPage data={data} isSignedIn={isSignedIn} isAdmin={isAdmin} apiFetch={apiFetch} />} />
        <Route path="/admin" element={isAdmin
          ? <AdminPage apiFetch={apiFetch} reloadRepairData={data.loadData} />
          : <p className="status error" role="alert">Administrator access is required.</p>} />
        <Route path="*" element={<p className="status error" role="alert">Page not found. <button type="button" onClick={() => navigate('/')}>Return to dashboard</button></p>} />
      </Routes>
    </>
  )
}
