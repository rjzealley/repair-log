import { useMemo, useRef, useState } from 'react'
import { apiBase } from '../api'
import type { RepairRecord } from '../types'
import { formatDate } from '../utils'

interface Props {
  repairs: RepairRecord[]
}

function GalleryImage({ repair, thumbnail = false }: { repair: RepairRecord; thumbnail?: boolean }) {
  const [failed, setFailed] = useState(false)

  if (failed) return <span className="gallery-image-error" role="status">Unable to load image.</span>

  return (
    <img
      src={`${apiBase}/api/repairs/${repair.repair_id}/image?image=${encodeURIComponent(repair.rp_image ?? '')}`}
      alt={thumbnail ? '' : `Image for ${repair.rp_item}`}
      loading={thumbnail ? 'lazy' : undefined}
      onError={() => setFailed(true)}
    />
  )
}

function RepairDetails({ repair }: { repair: RepairRecord }) {
  const fixed = Boolean(repair.rp_fixed)
  return (
    <div className="gallery-details">
      <span>{repair.rp_item}</span>
      <span>{formatDate(repair.event_date)}</span>
      <span className={`gallery-fixed ${fixed ? 'fixed' : 'not-fixed'}`} role="img" aria-label={fixed ? 'Fixed' : 'Not fixed'} title={fixed ? 'Fixed' : 'Not fixed'}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          {fixed
            ? <path d="M4 12l5 5L20 6" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            : <path d="M5 5l14 14M19 5L5 19" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />}
        </svg>
      </span>
    </div>
  )
}

export function RepairGallery({ repairs }: Props) {
  const images = useMemo(() => repairs
    .filter((repair) => repair.rp_image?.trim())
    .sort((a, b) => b.rp_uid - a.rp_uid || b.repair_id - a.repair_id), [repairs])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const selectedIndex = images.findIndex((repair) => repair.repair_id === selectedId)
  const selected = images[selectedIndex]
  const openedFrom = useRef<HTMLButtonElement | null>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const previousButton = useRef<HTMLButtonElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)

  const closeDialog = () => {
    setSelectedId(null)
    openedFrom.current?.focus()
  }

  const navigateTo = (index: number) => {
    if ((index === 0 && document.activeElement === previousButton.current)
      || (index === images.length - 1 && document.activeElement === nextButton.current)) {
      closeButton.current?.focus()
    }
    setSelectedId(images[index].repair_id)
  }

  return (
    <div className="stat-card gallery-card">
      <h2>Gallery</h2>
      {images.length === 0 ? <p className="dashboard-empty">No repair images available.</p> : (
        <div className="gallery-grid">
          {images.slice(0, 6).map((repair) => (
            <div className="gallery-thumbnail" key={repair.repair_id}>
              <button
                type="button"
                className="gallery-thumbnail-button"
                aria-label={`View image for ${repair.rp_item}, ${formatDate(repair.event_date)}`}
                onClick={(event) => {
                  openedFrom.current = event.currentTarget
                  setSelectedId(repair.repair_id)
                }}
              >
                <GalleryImage key={repair.rp_image} repair={repair} thumbnail />
              </button>
              <RepairDetails repair={repair} />
            </div>
          ))}
        </div>
      )}
      {selected && (
        <div className="modal-backdrop" role="presentation" onClick={closeDialog}>
          <section className="modal gallery-modal" role="dialog" aria-modal="true" aria-label="Gallery image" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => {
            if (event.key === 'Escape') closeDialog()
            if (event.key === 'ArrowLeft' && selectedIndex > 0) navigateTo(selectedIndex - 1)
            if (event.key === 'ArrowRight' && selectedIndex < images.length - 1) navigateTo(selectedIndex + 1)
            if (event.key === 'Tab') {
              const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
              const first = buttons[0]
              const last = buttons[buttons.length - 1]
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault()
                last?.focus()
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault()
                first?.focus()
              }
            }
          }}>
            <div className="modal-header">
              <h2>Gallery</h2>
              <button ref={closeButton} type="button" className="modal-close" onClick={closeDialog} aria-label="Close gallery" autoFocus>X</button>
            </div>
            <div className="gallery-viewer">
              <button ref={previousButton} type="button" className="gallery-navigation" aria-label="Previous image" disabled={selectedIndex === 0} onClick={() => navigateTo(selectedIndex - 1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
              <div className="gallery-viewer-image">
                <GalleryImage key={`${selected.repair_id}-${selected.rp_image}`} repair={selected} />
              </div>
              <button ref={nextButton} type="button" className="gallery-navigation" aria-label="Next image" disabled={selectedIndex === images.length - 1} onClick={() => navigateTo(selectedIndex + 1)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            </div>
            <div className="gallery-viewer-details" aria-live="polite">
              <RepairDetails repair={selected} />
              <span>{selectedIndex + 1} / {images.length}</span>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
