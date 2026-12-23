import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import type { Map as MapboxMap } from 'mapbox-gl'
import { MAPBOX_USER_ZOOM } from '../../services/mapbox/config'
import type { Place } from '../../types'
import { LoadBoundary } from '../ui/LoadBoundary'

/** Mapbox is larger than the rest of the app, so it is only downloaded for a visible map. */
const PackMapCanvas = lazy(() => import('./PackMapCanvas'))

export interface PackMapPlace extends Place {
  metCount?: number
  lastSeenCount?: number
  interactionCount?: number
  lastInteractionDate?: string | null
}

export interface PackMapProps {
  places: PackMapPlace[]
  height?: string
  center?: { longitude: number; latitude: number }
  zoom?: number
  currentLocation?: { latitude: number; longitude: number; accuracy?: number } | null
  selectedPlace?: string | null
  singlePlaceId?: string
  onPlaceSelect?: (place: PackMapPlace) => void
  onOpenPlace?: (placeId: string) => void
  onMapReady?: (map: MapboxMap) => void
  fitBounds?: boolean
  scrollWheelZoom?: boolean
  /** When false, map is a static preview (no pan/zoom; touches pass through for parent scroll). */
  interactive?: boolean
  emptyMessage?: string
  showClustering?: boolean
}

export function PackMap(props: PackMapProps) {
  const height = props.height ?? '320px'
  const placeholderRef = useRef<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(false)

  // Tabs stay mounted while hidden, so mounting alone does not mean the map is on screen.
  useEffect(() => {
    const el = placeholderRef.current
    if (visible || !el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true)
      },
      { rootMargin: '200px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])

  const placeholder = (
    <div ref={placeholderRef} className="bg-pack-card w-full rounded-2xl" style={{ height }} />
  )
  if (!visible) return placeholder

  return (
    <LoadBoundary message="The map couldn’t load." height={height}>
      <Suspense fallback={placeholder}>
        <PackMapCanvas {...props} />
      </Suspense>
    </LoadBoundary>
  )
}

export function PackMapPreview({
  place,
  height = '160px',
}: {
  place: Place | null
  height?: string
}) {
  if (!place?.latitude || !place?.longitude) return null
  return (
    <PackMap
      places={[place]}
      height={height}
      center={{ longitude: place.longitude, latitude: place.latitude }}
      zoom={MAPBOX_USER_ZOOM}
      singlePlaceId={place.id}
      scrollWheelZoom={false}
      interactive={false}
      showClustering={false}
    />
  )
}
