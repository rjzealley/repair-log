import { useRef, useState } from 'react'
import { apiBase } from '../api'
import type { ApiFetch, RepairRecord } from '../types'

interface Props {
  repair: RepairRecord
  isSignedIn: boolean
  apiFetch: ApiFetch
  onClose: () => void
  onImageChange: (filename: string | null) => void
}

interface ImageResult {
  rp_image: string | null
  message?: string
  warning?: string
}

export function RepairImageDialog({ repair, isSignedIn, apiFetch, onClose, onImageChange }: Props) {
  const fileInput = useRef<HTMLInputElement>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [imageLoadError, setImageLoadError] = useState(false)
  const [dragging, setDragging] = useState(false)
  const hasImage = Boolean(repair.rp_image?.trim())
  const url = `${apiBase}/api/repairs/${repair.repair_id}/image`

  const updateImage = async (method: 'PUT' | 'DELETE', file?: File) => {
    setWorking(true)
    setError(null)
    try {
      const response = await apiFetch(url, method === 'PUT' && file
        ? { method, headers: { 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name) }, body: file }
        : { method })
      const result: ImageResult = await response.json()
      if (!response.ok) {
        throw new Error(response.status === 401
          ? 'Your session has expired. Please sign out and sign in again.'
          : result.message ?? 'Unable to update the image.')
      }
      setImageLoadError(false)
      onImageChange(result.rp_image)
      if (result.warning) setError(result.warning)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to update the image.')
    } finally {
      setWorking(false)
    }
  }

  const uploadImage = (file: File) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Choose a JPEG, PNG or WebP image.')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('Images must be at most 5 MB.')
      return
    }
    if (hasImage && !window.confirm('Replace the current image?')) return
    void updateImage('PUT', file)
  }

  const selectImage = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) uploadImage(file)
  }

  const dropImage = (event: React.DragEvent<HTMLButtonElement>) => {
    event.preventDefault()
    setDragging(false)
    if (working) return
    if (event.dataTransfer.files.length !== 1) {
      setError('Drop one image file.')
      return
    }
    uploadImage(event.dataTransfer.files[0])
  }

  const imageContent = hasImage && !imageLoadError
    ? <img src={`${url}?image=${encodeURIComponent(repair.rp_image ?? '')}`} alt={`Image for ${repair.rp_item}`} onError={() => setImageLoadError(true)} />
    : <p>{imageLoadError ? 'Unable to load the image.' : 'No image available.'}</p>

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => { if (!working) onClose() }}>
      <section className="modal repair-image-modal" role="dialog" aria-modal="true" aria-label="Repair image" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <h2>Repair image</h2>
          <button type="button" className="modal-close" onClick={onClose} disabled={working} aria-label="Close image dialog">X</button>
        </div>
        {isSignedIn ? (
          <button
            type="button"
            className={`repair-image-frame repair-image-dropzone${dragging ? ' dragging' : ''}`}
            aria-label={hasImage ? 'Replace image' : 'Upload image'}
            aria-describedby="repair-image-instructions"
            disabled={working}
            onClick={() => fileInput.current?.click()}
            onDragOver={(event) => {
              event.preventDefault()
              if (!working) setDragging(true)
            }}
            onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
            }}
            onDrop={dropImage}
          >
            {imageContent}
          </button>
        ) : <div className="repair-image-frame">{imageContent}</div>}
        {isSignedIn && (
          <div className="repair-image-actions">
            <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={selectImage} />
            <button type="button" className="icon-button danger" title="Remove image" aria-label="Remove image" disabled={working || !hasImage} onClick={() => { if (window.confirm('Remove this image?')) void updateImage('DELETE') }}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 7h14M9 7V5h6v2m-8 0 1 12h8l1-12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <span id="repair-image-instructions">{working ? 'Working...' : `Click or drop an image to ${hasImage ? 'replace' : 'upload'} it.`}</span>
          </div>
        )}
        {error && <p className="status error" role="alert">{error}</p>}
      </section>
    </div>
  )
}
