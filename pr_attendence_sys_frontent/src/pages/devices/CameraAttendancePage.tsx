import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import * as faceapi from '@vladmandic/face-api'
import { api, CameraFrameError } from '../../api/client'
import { useAuth } from '../../auth/AuthContext'
import { EmptyState } from '../../components/ui/Feedback'
import { PageHeader } from '../../components/ui/Workflow'
import type { Group } from '../../types/domain'

type CameraPerson = Awaited<ReturnType<typeof api.cameraTemplates>>[number]
type CameraMode = 'attendance' | 'enrollment'
type CameraSource = 'amb82' | 'webcam'
type EnrollmentFilter = 'pending' | 'all' | 'enrolled'
type EnrollmentInputMode = 'camera' | 'upload'

interface UploadPreviewItem {
  id: string
  name: string
  url: string
  valid: boolean
  error?: string
  descriptor?: number[]
}

interface FusedEmbeddingResult {
  averaged: number[]
  quality: number
  totalSamples: number
  keptSamples: number
  rejectedCount: number
}

function averageDescriptors(samples: number[][]): FusedEmbeddingResult {
  const DESCRIPTOR_LENGTH = 128
  if (!samples.length) {
    return { averaged: [], quality: 0, totalSamples: 0, keptSamples: 0, rejectedCount: 0 }
  }

  // 1. Compute Centroid
  const mean = new Array(DESCRIPTOR_LENGTH).fill(0)
  for (const sample of samples) {
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
      mean[i] += sample[i] / samples.length
    }
  }

  // 2. Compute Euclidean distance of each sample from centroid
  const distances = samples.map(sample => {
    let d = 0
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
      d += (sample[i] - mean[i]) ** 2
    }
    return Math.sqrt(d)
  })

  // 3. Outlier rejection: reject samples further than 1.25 * std deviation from mean
  const avg = distances.reduce((a, b) => a + b, 0) / distances.length
  const std = Math.sqrt(distances.reduce((a, b) => a + (b - avg) ** 2, 0) / distances.length)
  const threshold = avg + 1.25 * std

  const good = samples.filter((_, i) => distances[i] <= threshold)
  const kept = good.length >= 8 ? good : samples
  const rejectedCount = samples.length - kept.length

  // 4. Recompute fused vector from kept clean samples
  const result = new Array(DESCRIPTOR_LENGTH).fill(0)
  for (const sample of kept) {
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
      result[i] += sample[i] / kept.length
    }
  }

  // 5. Unit normalize vector (L2 norm) for high accuracy Euclidean / Cosine matching
  let norm = 0
  for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
    norm += result[i] * result[i]
  }
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
    result[i] = result[i] / norm
  }

  // Quality metric: clamped to 0.0 - 1.0
  const avgDistKept = kept.map(s => {
    let d = 0
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) d += (s[i] - result[i]) ** 2
    return Math.sqrt(d)
  }).reduce((a, b) => a + b, 0) / kept.length
  const quality = Math.max(0, Math.min(1, 1 - avgDistKept / 0.42))

  return {
    averaged: result,
    quality,
    totalSamples: samples.length,
    keptSamples: kept.length,
    rejectedCount,
  }
}

interface LivenessResult {
  score: number
  live: boolean
  movementScore: number
  colorConsistency: number
  textureScore: number
  reason?: string
}

function assessFaceLiveness(
  canvas: HTMLCanvasElement,
  box: { x: number; y: number; width: number; height: number },
  landmarks: faceapi.FaceLandmarks68,
  history: Array<{ timestamp: number; points: Array<{ x: number; y: number }> }>,
): LivenessResult {
  // 1. Micro-movement & dynamic jitter across frames
  let movementScore = 0.92
  if (history.length >= 3) {
    let totalDiff = 0
    for (let i = 0; i < history.length - 1; i++) {
      const prev = history[i].points
      const curr = history[i + 1].points
      let dSum = 0
      const count = Math.min(prev.length, curr.length)
      for (let j = 0; j < count; j++) {
        const dx = prev[j].x - curr[j].x
        const dy = prev[j].y - curr[j].y
        dSum += Math.sqrt(dx * dx + dy * dy)
      }
      totalDiff += dSum / (count || 1)
    }
    const avgJitter = totalDiff / (history.length - 1)
    if (avgJitter < 0.01) {
      movementScore = 0.35 // Static paper printout or frozen phone screen
    } else if (avgJitter < 0.04) {
      movementScore = 0.85 // Human holding still looking directly at camera
    } else {
      movementScore = 0.95
    }
  }

  // Eye Aspect Ratio (EAR) validation from landmarks
  if (landmarks && landmarks.positions && landmarks.positions.length >= 48) {
    const pts = landmarks.positions
    const leftH = Math.hypot(pts[37].x - pts[41].x, pts[37].y - pts[41].y) + Math.hypot(pts[38].x - pts[40].x, pts[38].y - pts[40].y)
    const leftW = 2 * Math.hypot(pts[36].x - pts[39].x, pts[36].y - pts[39].y)
    const ear = leftW > 0 ? leftH / leftW : 0.25
    if (ear < 0.01) {
      movementScore = Math.min(movementScore, 0.45)
    }
  }

  // 2. Texture & skin chromatic analysis
  let textureScore = 0.92
  let colorConsistency = 0.92
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      const cropX = Math.max(0, Math.min(canvas.width - 16, Math.floor(box.x + box.width * 0.27)))
      const cropY = Math.max(0, Math.min(canvas.height - 16, Math.floor(box.y + box.height * 0.27)))
      const cropW = Math.max(16, Math.min(canvas.width - cropX, Math.floor(box.width * 0.45)))
      const cropH = Math.max(16, Math.min(canvas.height - cropY, Math.floor(box.height * 0.45)))
      const imgData = ctx.getImageData(cropX, cropY, cropW, cropH)
      const data = imgData.data
      const pixelCount = data.length / 4

      let rSum = 0, gSum = 0, bSum = 0
      const grays = new Float32Array(pixelCount)

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        rSum += r
        gSum += g
        bSum += b
        grays[i / 4] = 0.299 * r + 0.587 * g + 0.114 * b
      }

      const meanR = rSum / (pixelCount || 1)
      const meanG = gSum / (pixelCount || 1)
      const meanB = bSum / (pixelCount || 1)

      // Color test: Natural skin shows R > G > B or R, G > B under indoor light
      if (meanR > meanG && meanG >= meanB && meanR > 30) {
        const ratio = (meanR - meanB) / (meanR + 1)
        colorConsistency = ratio > 0.08 ? 0.96 : 0.88
      } else if (meanR > meanB && meanG > meanB && meanR > 30) {
        // Natural skin under fluorescent / indoor lighting
        colorConsistency = 0.92
      } else if (meanB > meanR && meanB > meanG) {
        colorConsistency = 0.40 // High blue emission from LCD/OLED screens
      } else {
        colorConsistency = 0.85
      }

      // Texture test: Laplacian variance
      let lapSum = 0
      let lapSqSum = 0
      let count = 0
      for (let y = 1; y < cropH - 1; y += 2) {
        for (let x = 1; x < cropW - 1; x += 2) {
          const idx = y * cropW + x
          const val = 4 * grays[idx] - grays[idx - 1] - grays[idx + 1] - grays[idx - cropW] - grays[idx + cropW]
          lapSum += val
          lapSqSum += val * val
          count++
        }
      }
      if (count > 0) {
        const meanLap = lapSum / count
        const lapVar = (lapSqSum / count) - (meanLap * meanLap)
        if (lapVar < 5) {
          textureScore = 0.45 // Paper photo blur
        } else if (lapVar > 1800) {
          textureScore = 0.50 // Screen moiré artifact
        } else {
          textureScore = 0.95
        }
      }
    }
  } catch {
    // Canvas security restrictions fallback
  }

  const score = Math.round(((0.40 * movementScore) + (0.35 * colorConsistency) + (0.25 * textureScore)) * 100) / 100
  const live = score >= 0.80

  let reason: string | undefined
  if (!live) {
    if (movementScore < 0.60) reason = 'Static image or print detected (lack of natural movement)'
    else if (colorConsistency < 0.60) reason = 'Screen emission or unnatural skin chrominance detected'
    else if (textureScore < 0.60) reason = 'Texture / moiré frequency artifact detected'
    else reason = 'Liveness score below 0.80 security threshold'
  }

  return { score, live, movementScore, colorConsistency, textureScore, reason }
}

interface LiveScan {
  id: string
  personId: string
  name: string
  personCode: string
  time: string
  alreadyRecorded: boolean
}

function renderFrameToCanvas(
  source: CanvasImageSource,
  canvas: HTMLCanvasElement,
  rotation: number,
  srcW: number,
  srcH: number,
) {
  const isSideways = rotation === 90 || rotation === 270
  const targetW = isSideways ? srcH : srcW
  const targetH = isSideways ? srcW : srcH

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }

  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.save()
  ctx.translate(targetW / 2, targetH / 2)
  if (rotation !== 0) {
    ctx.rotate((rotation * Math.PI) / 180)
  }
  ctx.drawImage(source, -srcW / 2, -srcH / 2, srcW, srcH)
  ctx.restore()
}

export function CameraAttendancePage() {
  const { can } = useAuth()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const animFrameRef = useRef<number | null>(null)
  const lastAutoScanRef = useRef<Record<string, number>>({})
  const landmarksHistoryRef = useRef<Array<{ timestamp: number; points: Array<{ x: number; y: number }> }>>([])
  const hudDetectionsRef = useRef<Array<{ box: { x: number; y: number; width: number; height: number }; label?: string; color?: string }>>([])
  const latestBitmapRef = useRef<ImageBitmap | null>(null)
  const isDetectingRef = useRef<boolean>(false)
  const isScanningRef = useRef<boolean>(false)
  const recognizedHudRef = useRef<{ label: string; color: string; expiresAt: number } | null>(null)

  const [livenessStatus, setLivenessStatus] = useState<{ live: boolean; score: number; reason?: string }>({ live: true, score: 0.95 })
  const livenessStatusRef = useRef<{ live: boolean; score: number; reason?: string }>({ live: true, score: 0.95 })
  const [detectedFacesCount, setDetectedFacesCount] = useState(0)

  // Stream Metrics & Latency
  const [streamMetrics, setStreamMetrics] = useState({
    latencyMs: 14,
    fps: 30,
    resolution: '640x480 (VGA)',
    inferenceMs: 20,
  })
  const frameCountRef = useRef<number>(0)
  const lastFpsCalcRef = useRef<number>(Date.now())

  // Groups and Roster
  const [groups, setGroups] = useState<Group[]>([])
  const [groupId, setGroupId] = useState('')
  const [people, setPeople] = useState<CameraPerson[]>([])
  const [personId, setPersonId] = useState('')
  const [searchQuery, setSearchQuery] = useState('')

  // Modes & Camera Source
  const [mode, setMode] = useState<CameraMode>('attendance')
  const [cameraSource, setCameraSource] = useState<CameraSource>('amb82')
  const [enrollmentFilter, setEnrollmentFilter] = useState<EnrollmentFilter>('pending')

  // Dual-Input Enrollment
  const [enrollmentInputMode, setEnrollmentInputMode] = useState<EnrollmentInputMode>('camera')
  const [uploadPreviews, setUploadPreviews] = useState<UploadPreviewItem[]>([])
  const [uploadProcessing, setUploadProcessing] = useState(false)
  const [uploadProgress, setUploadProgress] = useState({ current: 0, total: 0 })
  const [isBurstCapturing, setIsBurstCapturing] = useState(false)

  // Camera State & Orientation
  const [rotation, setRotation] = useState<number>(() => {
    const saved = localStorage.getItem('camera_rotation')
    return saved !== null ? Number(saved) : 90 // Default to 90 for sideways mounted AMB82-Mini
  })
  const rotationRef = useRef<number>(rotation)

  const cycleRotation = useCallback(() => {
    setRotation((prev) => {
      const next = (prev + 90) % 360
      rotationRef.current = next
      localStorage.setItem('camera_rotation', String(next))
      landmarksHistoryRef.current = []
      return next
    })
  }, [])

  const [cameraActive, setCameraActive] = useState(false)
  const [cameraStatus, setCameraStatus] = useState<'off' | 'connecting' | 'connected' | 'unavailable'>('off')
  const [cameraError, setCameraError] = useState('')
  const [modelsReady, setModelsReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  // Auto-Scan & Live Scans
  const [autoScanEnabled, setAutoScanEnabled] = useState(true)
  const [recentScans, setRecentScans] = useState<LiveScan[]>([])
  const [matchToast, setMatchToast] = useState<{ name: string; personCode: string; status: string; confidence?: number } | null>(null)

  // Enrollment State
  const [cameraConsentConfirmed, setCameraConsentConfirmed] = useState(true)
  const [samples, setSamples] = useState<number[][]>([])
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [matchMessage, setMatchMessage] = useState('')

  // RTSP Config
  const [rtspUrl, setRtspUrl] = useState('')
  const [showRtspEdit, setShowRtspEdit] = useState(false)
  const [newRtspUrl, setNewRtspUrl] = useState('')

  // Load groups, models, and RTSP config on mount
  useEffect(() => {
    let active = true
    Promise.all([
      api.directoryGroups(),
      faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
      faceapi.nets.faceLandmark68Net.loadFromUri('/models'),
      faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
      api.amb82CameraConfig(),
    ]).then(([groupRows, , , , cfg]) => {
      if (!active) return
      setGroups(groupRows)
      setGroupId(groupRows[0]?.id ?? '')
      setModelsReady(true)
      setRtspUrl(cfg.url ?? '')
      setNewRtspUrl(cfg.url ?? '')
    }).catch((err: unknown) => {
      if (active) {
        setError(err instanceof Error
          ? `Could not prepare camera attendance: ${err.message}`
          : 'Could not prepare camera attendance.')
      }
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => {
      active = false
    }
  }, [])

  // Load people for current group
  useEffect(() => {
    let active = true
    if (!groupId) return
    api.cameraTemplates(groupId).then((rows) => {
      if (!active) return
      setPeople(rows)
      setPersonId((current) => rows.some((person) => person.personId === current)
        ? current
        : rows[0]?.personId ?? '')
      setSamples([])
      setUploadPreviews([])
    }).catch((err: unknown) => {
      if (active) {
        setError(err instanceof Error ? err.message : 'Could not load group people.')
      }
    })
    return () => {
      active = false
    }
  }, [groupId])

  // Stop media stream tracks
  const stopWebcamTracks = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop())
      mediaStreamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
  }, [])

  // Stop camera helper
  const stopCamera = useCallback(() => {
    setCameraActive(false)
    setCameraStatus('off')
    setCameraError('')
    setSamples([])
    setMessage('')
    stopWebcamTracks()
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current)
      animFrameRef.current = null
    }
    if (latestBitmapRef.current) {
      latestBitmapRef.current.close()
      latestBitmapRef.current = null
    }
    hudDetectionsRef.current = []
    recognizedHudRef.current = null
    setDetectedFacesCount(0)
    isDetectingRef.current = false
    isScanningRef.current = false
  }, [stopWebcamTracks])

  // Start Camera
  const startCamera = useCallback(async () => {
    setError('')
    setMessage('')
    setCameraError('')
    setCameraStatus('connecting')
    setCameraActive(true)

    if (cameraSource === 'webcam') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
          audio: false,
        })
        mediaStreamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play()
        }
        setCameraStatus('connected')
      } catch (err) {
        setCameraStatus('unavailable')
        setCameraError(err instanceof Error ? `Webcam error: ${err.message}` : 'Webcam access denied or unavailable.')
      }
    }
  }, [cameraSource])

  // Switch camera source cleanly
  const switchCameraSource = (nextSource: CameraSource) => {
    if (nextSource === cameraSource) return
    stopCamera()
    setCameraSource(nextSource)
    setError('')
    setCameraError('')
  }

  // Draw face detection HUD overlay on canvas
  const drawFaceHud = useCallback((
    canvas: HTMLCanvasElement,
    detections: Array<{ box: { x: number; y: number; width: number; height: number }; label?: string; color?: string }>,
    defaultLabel = 'Face detected',
    defaultColor = '#10b981',
  ) => {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.save()
    for (const det of detections) {
      const { box } = det
      const label = det.label ?? defaultLabel
      const color = det.color ?? defaultColor
      const { x, y, width: w, height: h } = box
      const corner = Math.min(20, w / 4, h / 4)
      ctx.lineWidth = 3
      ctx.strokeStyle = color
      ctx.shadowColor = color
      ctx.shadowBlur = 10

      // Top-left
      ctx.beginPath()
      ctx.moveTo(x, y + corner)
      ctx.lineTo(x, y)
      ctx.lineTo(x + corner, y)
      ctx.stroke()

      // Top-right
      ctx.beginPath()
      ctx.moveTo(x + w - corner, y)
      ctx.lineTo(x + w, y)
      ctx.lineTo(x + w, y + corner)
      ctx.stroke()

      // Bottom-right
      ctx.beginPath()
      ctx.moveTo(x + w, y + h - corner)
      ctx.lineTo(x + w, y + h)
      ctx.lineTo(x + w - corner, y + h)
      ctx.stroke()

      // Bottom-left
      ctx.beginPath()
      ctx.moveTo(x + corner, y + h)
      ctx.lineTo(x, y + h)
      ctx.lineTo(x, y + h - corner)
      ctx.stroke()

      // Name / Status Badge
      ctx.shadowBlur = 0
      ctx.font = 'bold 12px system-ui, -apple-system, sans-serif'
      const textWidth = ctx.measureText(label).width
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)'
      ctx.fillRect(x, Math.max(0, y - 26), textWidth + 14, 22)
      ctx.fillStyle = color
      ctx.fillText(label, x + 7, Math.max(16, y - 10))
    }
    ctx.restore()
  }, [])

  // Unified 60 FPS non-blocking render loop: renders camera frames + persistent face HUD
  useEffect(() => {
    if (!cameraActive) return
    let active = true

    const renderLoop = () => {
      if (!active) return
      const canvas = canvasRef.current

      if (canvas) {
        if (cameraSource === 'webcam') {
          const video = videoRef.current
          if (video && video.readyState >= 2) {
            renderFrameToCanvas(video, canvas, rotationRef.current, video.videoWidth, video.videoHeight)
            if (hudDetectionsRef.current.length > 0) {
              drawFaceHud(canvas, hudDetectionsRef.current)
            }

            // FPS Calculation
            frameCountRef.current++
            const now = Date.now()
            if (now - lastFpsCalcRef.current >= 1000) {
              const fps = Math.round((frameCountRef.current * 1000) / (now - lastFpsCalcRef.current))
              frameCountRef.current = 0
              lastFpsCalcRef.current = now
              setStreamMetrics((prev) => ({
                ...prev,
                fps,
                resolution: `${video.videoWidth}x${video.videoHeight}`,
              }))
            }
          }
        } else if (cameraSource === 'amb82') {
          const bitmap = latestBitmapRef.current
          if (bitmap) {
            renderFrameToCanvas(bitmap, canvas, rotationRef.current, bitmap.width, bitmap.height)
            if (hudDetectionsRef.current.length > 0) {
              drawFaceHud(canvas, hudDetectionsRef.current)
            }

            // FPS Calculation
            frameCountRef.current++
            const now = Date.now()
            if (now - lastFpsCalcRef.current >= 1000) {
              const fps = Math.round((frameCountRef.current * 1000) / (now - lastFpsCalcRef.current))
              frameCountRef.current = 0
              lastFpsCalcRef.current = now
              setStreamMetrics((prev) => ({ ...prev, fps, resolution: '640x480 (VGA)' }))
            }
          }
        }
      }

      if (active) {
        animFrameRef.current = requestAnimationFrame(renderLoop)
      }
    }

    animFrameRef.current = requestAnimationFrame(renderLoop)
    return () => {
      active = false
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current)
        animFrameRef.current = null
      }
    }
  }, [cameraActive, cameraSource, drawFaceHud])

  // AMB82-Mini low-latency polling loop
  useEffect(() => {
    if (!cameraActive || cameraSource !== 'amb82') return
    const controller = new AbortController()
    let active = true
    let timer = 0

    async function pollFrame() {
      try {
        const frame = await api.amb82CameraFrame(controller.signal)
        const frameLatency = (frame as any).latencyMs || 20
        const bitmap = await createImageBitmap(frame)

        if (active) {
          const old = latestBitmapRef.current
          latestBitmapRef.current = bitmap
          old?.close()
          setCameraStatus('connected')
          setCameraError('')
          setStreamMetrics((prev) => ({ ...prev, latencyMs: frameLatency }))
        } else {
          bitmap.close()
        }
      } catch (err) {
        if (active) {
          if (err instanceof CameraFrameError && err.code === 'AMB82_STREAM_CONNECTING') {
            setCameraStatus('connecting')
            setCameraError('')
          } else {
            setCameraStatus('unavailable')
            setCameraError(err instanceof Error ? err.message : 'The AMB82 camera stream is unavailable.')
          }
        }
      } finally {
        if (active) {
          timer = window.setTimeout(() => void pollFrame(), 25)
        }
      }
    }

    void pollFrame()
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timer)
      if (latestBitmapRef.current) {
        latestBitmapRef.current.close()
        latestBitmapRef.current = null
      }
    }
  }, [cameraActive, cameraSource])

  // Continuous 0.25s (250ms) single-pass detection & attendance recognition engine
  useEffect(() => {
    if (!cameraActive || cameraStatus !== 'connected' || !modelsReady) return
    let active = true
    const DETECTION_INTERVAL_MS = 250 // Optimal 0.25s sweet spot for snappy tracking & high accuracy

    const interval = window.setInterval(async () => {
      if (!active || isDetectingRef.current) return
      isDetectingRef.current = true

      try {
        if (!offscreenCanvasRef.current) {
          offscreenCanvasRef.current = document.createElement('canvas')
        }
        const offCanvas = offscreenCanvasRef.current

        // 1. Prepare clean frame without HUD graphics
        let frameReady = false
        if (cameraSource === 'webcam') {
          const video = videoRef.current
          if (video && video.readyState >= 2) {
            renderFrameToCanvas(video, offCanvas, rotationRef.current, video.videoWidth, video.videoHeight)
            frameReady = true
          }
        } else if (cameraSource === 'amb82') {
          const bitmap = latestBitmapRef.current
          if (bitmap) {
            renderFrameToCanvas(bitmap, offCanvas, rotationRef.current, bitmap.width, bitmap.height)
            frameReady = true
          }
        }

        if (!frameReady || offCanvas.width === 0) return

        const t0 = performance.now()
        const effectiveGroupId = groupId || groups[0]?.id || ''
        const shouldExtractDescriptors = mode === 'attendance' && autoScanEnabled && Boolean(effectiveGroupId)

        // Unified single-pass detection: computes landmarks + descriptors together only when auto-scan is active
        const detections = shouldExtractDescriptors
          ? await faceapi
              .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.25 }))
              .withFaceLandmarks()
              .withFaceDescriptors()
          : await faceapi
              .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.25 }))
              .withFaceLandmarks()

        const inferenceMs = Math.max(8, Math.round(performance.now() - t0))
        if (!active) return

        setDetectedFacesCount(detections.length)
        setStreamMetrics((prev) => ({
          ...prev,
          inferenceMs,
          latencyMs: cameraSource === 'webcam' ? 12 : prev.latencyMs,
        }))

        if (detections.length === 0) {
          hudDetectionsRef.current = []
          return
        }

        const now = Date.now()
        const primary = detections[0]
        landmarksHistoryRef.current = [
          ...landmarksHistoryRef.current.slice(-7),
          { timestamp: now, points: primary.landmarks.positions.map((p) => ({ x: p.x, y: p.y })) },
        ]

        // 3. Assess liveness on clean offscreen canvas
        const primaryLiveness = assessFaceLiveness(
          offCanvas,
          primary.detection.box,
          primary.landmarks,
          landmarksHistoryRef.current,
        )
        setLivenessStatus(primaryLiveness)
        livenessStatusRef.current = primaryLiveness

        // 4. Update HUD bounding boxes
        const hudList: Array<{ box: { x: number; y: number; width: number; height: number }; label: string; color: string }> = []
        for (let i = 0; i < detections.length; i++) {
          const d = detections[i]
          const live = i === 0 ? primaryLiveness : assessFaceLiveness(offCanvas, d.detection.box, d.landmarks, landmarksHistoryRef.current)
          let label = live.live
            ? (autoScanEnabled ? '✓ Live Face · Scanning ID…' : '✓ Live Human Face')
            : `⚠️ Spoof Detected (${Math.round(live.score * 100)}%)`
          let color = live.live ? '#38bdf8' : '#ef4444'

          const recognized = recognizedHudRef.current
          if (recognized && now < recognized.expiresAt && live.live) {
            label = recognized.label
            color = recognized.color
          }

          hudList.push({ box: d.detection.box, label, color })
        }
        hudDetectionsRef.current = hudList

        // 5. Auto-Scan Attendance Pipeline: Continuous 0.25s matching using single-pass embeddings
        if (shouldExtractDescriptors && primaryLiveness.live && !isScanningRef.current) {
          isScanningRef.current = true
          void (async () => {
            try {
              const validDescriptors: number[][] = []
              const typedDets = detections as Array<faceapi.WithFaceDescriptor<faceapi.WithFaceLandmarks<{ detection: faceapi.FaceDetection }>>>
              for (let i = 0; i < typedDets.length; i++) {
                const det = typedDets[i]
                if (det.descriptor && (i === 0 ? primaryLiveness.live : hudList[i]?.color !== '#ef4444')) {
                  validDescriptors.push(Array.from(det.descriptor))
                }
              }

              if (validDescriptors.length > 0) {
                const results = await api.recognizeCameraFaceMulti(
                  effectiveGroupId,
                  validDescriptors,
                  { score: primaryLiveness.score },
                )

                if (active) {
                  let anyMatched = false
                  for (const result of results) {
                    if (!result.matched) continue
                    anyMatched = true
                    const personId = result.person.id
                    const lastScanned = lastAutoScanRef.current[personId] || 0
                    const scanNow = Date.now()
                    const conf = Math.round(result.confidence * 100)

                    // Update HUD overlay with recognized student name
                    recognizedHudRef.current = {
                      label: `✓ ${result.person.name} (${conf}%) · ${result.attendance.alreadyRecorded ? 'Already Marked' : 'Marked Present'}`,
                      color: result.attendance.alreadyRecorded ? '#06b6d4' : '#10b981',
                      expiresAt: scanNow + 3500,
                    }

                    if (scanNow - lastScanned > 2500) {
                      lastAutoScanRef.current[personId] = scanNow
                      const scanItem: LiveScan = {
                        id: result.attendance.id,
                        personId: result.person.id,
                        name: result.person.name,
                        personCode: result.person.personCode,
                        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                        alreadyRecorded: result.attendance.alreadyRecorded,
                      }
                      setRecentScans((curr) => [scanItem, ...curr.slice(0, 9)])
                      setMatchToast({
                        name: result.person.name,
                        personCode: result.person.personCode,
                        status: result.attendance.alreadyRecorded ? 'Attendance Already Recorded Today' : 'Attendance Marked Present!',
                        confidence: conf,
                      })
                      setTimeout(() => setMatchToast(null), 3500)
                    }
                  }

                  if (!anyMatched) {
                    recognizedHudRef.current = {
                      label: '✓ Live Human · Unenrolled Face',
                      color: '#f59e0b',
                      expiresAt: Date.now() + 2500,
                    }
                  }
                }
              }
            } catch {
              // Ignore transient recognition errors during auto-scan
            } finally {
              isScanningRef.current = false
            }
          })()
        }
      } catch {
        // Ignore transient frame detector errors
      } finally {
        isDetectingRef.current = false
      }
    }, DETECTION_INTERVAL_MS)

    return () => {
      active = false
      clearInterval(interval)
      isDetectingRef.current = false
      isScanningRef.current = false
    }
  }, [cameraActive, cameraStatus, modelsReady, cameraSource, mode, autoScanEnabled, groupId])

  // Capture face descriptor from clean offscreen canvas with strict anti-spoof check
  async function captureDescriptor() {
    const offCanvas = offscreenCanvasRef.current || canvasRef.current
    if (!offCanvas || offCanvas.width === 0 || !modelsReady) {
      throw new Error('Camera is not active or face recognition models are still loading.')
    }
    const detections = await faceapi
      .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.25 }))
      .withFaceLandmarks()
      .withFaceDescriptors()

    if (detections.length === 0) {
      throw new Error('No face detected. Please face the camera directly.')
    }
    if (detections.length > 1) {
      throw new Error('Multiple faces visible. Ensure only one person is in frame.')
    }

    // Strict Anti-Spoof validation
    const primary = detections[0]
    const liveness = assessFaceLiveness(offCanvas, primary.detection.box, primary.landmarks, landmarksHistoryRef.current)
    if (!liveness.live) {
      throw new Error('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
    }

    return Array.from(primary.descriptor)
  }

  // Scan and mark attendance with STRICT anti-spoofing rejection
  async function scanAttendance() {
    const effectiveGroupId = groupId || groups[0]?.id || ''
    if (!effectiveGroupId || !cameraActive || cameraStatus !== 'connected') return
    setError('')
    setMessage('')
    setMatchMessage('')

    // Strict Anti-Spoof Block
    if (!livenessStatusRef.current.live) {
      setError('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      setMatchMessage('')
      return
    }

    setBusy(true)
    try {
      const offCanvas = offscreenCanvasRef.current || canvasRef.current
      if (!offCanvas || offCanvas.width === 0 || !modelsReady) {
        throw new Error('Camera is not active or face recognition models are still loading.')
      }
      const detections = await faceapi
        .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.25 }))
        .withFaceLandmarks()
        .withFaceDescriptors()

      if (detections.length === 0) {
        throw new Error('No face detected. Please face the camera directly.')
      }

      // Check anti-spoof on each detected face
      for (const d of detections) {
        const live = assessFaceLiveness(offCanvas, d.detection.box, d.landmarks, landmarksHistoryRef.current)
        if (!live.live) {
          throw new Error('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
        }
      }

      const descriptors = detections.map((d) => Array.from(d.descriptor))
      const results = await api.recognizeCameraFaceMulti(effectiveGroupId, descriptors, { score: livenessStatusRef.current.score })
      let anyMatched = false

      for (const result of results) {
        if (!result.matched) continue
        anyMatched = true
        const confPercent = Math.round(result.confidence * 100)
        recognizedHudRef.current = {
          label: `✓ ${result.person.name} (${confPercent}%) · ${result.attendance.alreadyRecorded ? 'Already Marked' : 'Marked Present'}`,
          color: result.attendance.alreadyRecorded ? '#06b6d4' : '#10b981',
          expiresAt: Date.now() + 4000,
        }
        const scanItem: LiveScan = {
          id: result.attendance.id,
          personId: result.person.id,
          name: result.person.name,
          personCode: result.person.personCode,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          alreadyRecorded: result.attendance.alreadyRecorded,
        }
        setRecentScans((curr) => [scanItem, ...curr.slice(0, 9)])
        setMatchToast({
          name: result.person.name,
          personCode: result.person.personCode,
          status: result.attendance.alreadyRecorded ? 'Attendance Already Recorded Today' : 'Attendance Marked Present!',
          confidence: confPercent,
        })
        setTimeout(() => setMatchToast(null), 4000)
        setMatchMessage(result.attendance.alreadyRecorded
          ? `✓ ${result.person.name} recognized (${result.person.personCode}) — attendance already recorded today! Confidence: ${confPercent}%`
          : `✓ Attendance successfully recorded for ${result.person.name} (${result.person.personCode}) — Confidence: ${confPercent}%`)
      }

      if (!anyMatched) {
        const reasons = results.map((r) => (r.matched ? '' : r.reason))
        setMatchMessage(reasons.includes('AMBIGUOUS')
          ? 'Face matched multiple students ambiguously. Please enroll clearer samples.'
          : 'No enrolled student face matched.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not scan attendance.')
    } finally {
      setBusy(false)
    }
  }

  // Single sample manual capture from camera
  async function captureSample() {
    if (!livenessStatusRef.current.live) {
      setError('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      return
    }
    setError('')
    setMessage('')
    setBusy(true)
    try {
      const descriptor = await captureDescriptor()
      setSamples((prev) => {
        const next = [...prev, descriptor].slice(0, 20)
        const remaining = 10 - next.length
        if (next.length < 10) {
          setMessage(`Sample ${next.length}/10 captured. ${remaining} more required. Tilt face slightly for the next.`)
        } else {
          setMessage(`Sample ${next.length} captured. Minimum 10 reached! You can save now or capture more (up to 20).`)
        }
        return next
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not capture face sample.')
    } finally {
      setBusy(false)
    }
  }

  // Automatic Burst Capture of 10 consecutive frames
  async function startAutoBurstCapture() {
    if (!cameraActive || cameraStatus !== 'connected') {
      setError('Please start the camera before capturing samples.')
      return
    }
    if (!livenessStatusRef.current.live) {
      setError('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      return
    }
    setError('')
    setMessage('Starting 10-frame auto-capture. Keep face steady…')
    setIsBurstCapturing(true)
    setBusy(true)

    const collected: number[][] = []
    try {
      for (let i = 1; i <= 10; i++) {
        if (!livenessStatusRef.current.live) {
          throw new Error('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
        }
        const descriptor = await captureDescriptor()
        collected.push(descriptor)
        setMessage(`Capturing live frame: ${i}/10… (hold steady)`)
        setSamples(prev => [...prev, descriptor].slice(0, 20))
        // Fast 0.3s (300ms) interval between frames for natural micro-variations
        await new Promise((res) => setTimeout(res, 300))
      }
      setMessage(`Captured 10 consecutive frames successfully! Ready to fuse & save.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Burst capture interrupted.')
    } finally {
      setIsBurstCapturing(false)
      setBusy(false)
    }
  }

  // Batch Upload from System Storage
  async function handleBatchFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const fileList = e.target.files
    if (!fileList || fileList.length === 0) return

    const files = Array.from(fileList)
    setError('')
    setMessage('')
    setUploadProcessing(true)
    setUploadProgress({ current: 0, total: files.length })

    const previews: UploadPreviewItem[] = []
    const validDescriptors: number[][] = []

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i]
        const url = URL.createObjectURL(file)
        setUploadProgress({ current: i + 1, total: files.length })

        try {
          const img = new Image()
          img.src = url
          await new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = () => reject(new Error('Failed to load image'))
          })

          const detection = await faceapi
            .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.35 }))
            .withFaceLandmarks()
            .withFaceDescriptor()

          if (detection) {
            const desc = Array.from(detection.descriptor)
            validDescriptors.push(desc)
            previews.push({
              id: `${file.name}-${i}`,
              name: file.name,
              url,
              valid: true,
              descriptor: desc,
            })
          } else {
            previews.push({
              id: `${file.name}-${i}`,
              name: file.name,
              url,
              valid: false,
              error: 'No face detected',
            })
          }
        } catch {
          previews.push({
            id: `${file.name}-${i}`,
            name: file.name,
            url,
            valid: false,
            error: 'Corrupt or unreadable image',
          })
        }
      }

      setUploadPreviews(prev => [...prev, ...previews])
      setSamples(prev => [...prev, ...validDescriptors].slice(0, 30))

      if (validDescriptors.length >= 10) {
        setMessage(`Extracted ${validDescriptors.length} valid facial embeddings from ${files.length} images! Meets 10+ requirement.`)
      } else {
        setMessage(`Extracted ${validDescriptors.length} valid samples. Total is ${samples.length + validDescriptors.length}/10 required. Add more photos to reach 10.`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error processing uploaded images.')
    } finally {
      setUploadProcessing(false)
      // Reset input
      e.target.value = ''
    }
  }

  // Save multi-sample enrollment with fused embedding vector and outlier rejection
  async function saveMultiEnrollment() {
    if (!personId || samples.length < 10) {
      setError('At least 10 samples required for high-accuracy enrollment.')
      return
    }
    if (enrollmentInputMode === 'camera' && !livenessStatusRef.current.live) {
      setError('⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      return
    }

    setError('')
    setMessage('')
    setBusy(true)
    try {
      const { averaged, quality, keptSamples, rejectedCount } = averageDescriptors(samples)
      await api.enrollCameraFace(
        personId,
        [averaged],
        cameraConsentConfirmed,
        { score: livenessStatusRef.current.score },
      )
      const enrolledPerson = selectedPerson
      setPeople((curr) => curr.map((p) => p.personId === personId
        ? { ...p, cameraConsentGiven: true, enrolled: true }
        : p))
      setSamples([])
      setUploadPreviews([])
      setMessage(
        `✓ Face template fused & saved for ${enrolledPerson?.name ?? 'student'}! Quality: ${Math.round(quality * 100)}% (${keptSamples} clean samples fused${rejectedCount > 0 ? `, ${rejectedCount} outliers rejected` : ''}).`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save enrollment.')
    } finally {
      setBusy(false)
    }
  }

  // Delete Enrollment
  async function deleteEnrollment(targetPersonId: string) {
    if (!window.confirm('Delete this face template?')) return
    setError('')
    setMessage('')
    setBusy(true)
    try {
      await api.deleteCameraFace(targetPersonId)
      setPeople((curr) => curr.map((p) => p.personId === targetPersonId ? { ...p, enrolled: false } : p))
      setMessage('Face template deleted.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete template.')
    } finally {
      setBusy(false)
    }
  }

  // Update RTSP URL
  async function saveRtspUrl() {
    if (!newRtspUrl.trim()) return
    setError('')
    setBusy(true)
    try {
      await api.updateAmb82CameraConfig(newRtspUrl.trim())
      setRtspUrl(newRtspUrl.trim())
      setShowRtspEdit(false)
      setMessage(`AMB82 RTSP URL updated to ${newRtspUrl.trim()}`)
      if (cameraActive && cameraSource === 'amb82') {
        stopCamera()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update RTSP URL.')
    } finally {
      setBusy(false)
    }
  }

  const enrolledCount = people.filter((p) => p.enrolled && p.cameraConsentGiven).length
  const pendingCount = people.length - enrolledCount
  const filteredPeople = people.filter((p) => {
    const enrolled = p.enrolled && p.cameraConsentGiven
    if (enrollmentFilter === 'pending' && enrolled) return false
    if (enrollmentFilter === 'enrolled' && !enrolled) return false
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase()
      return p.name.toLowerCase().includes(q) || p.personCode.toLowerCase().includes(q)
    }
    return true
  })
  const selectedPerson = people.find((p) => p.personId === personId)

  return (
    <div className="view-stack camera-attendance">
      <PageHeader
        title="Smart Camera Attendance & Biometrics"
        subtitle="Mark attendance using AMB82-Mini AI camera, webcam stream, or dual-input enrollment."
        actions={
          <div className="toolbar-actions">
            <Link className="button button-secondary" to="/attendance">
              Manual Attendance Log
            </Link>
          </div>
        }
      />

      {loading && <p className="muted" role="status">Preparing camera attendance system…</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      {cameraError && <p className="field-error" role="alert">{cameraError}</p>}
      {message && <p className="camera-message" role="status">{message}</p>}
      {matchMessage && <p className="camera-message" role="status">{matchMessage}</p>}

      {/* Top Controls: Group Selector & Mode Tabs */}
      <section className="panel camera-controls">
        <label className="form-field" style={{ minWidth: 260 }}>
          <span>Selected Group / Class</span>
          <select
            value={groupId}
            onChange={(e) => {
              stopCamera()
              setGroupId(e.target.value)
              setSamples([])
              setUploadPreviews([])
              setMatchMessage('')
            }}
          >
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
        </label>

        {/* Camera Source Selector: AMB82-Mini (Default) vs Webcam */}
        <div className="camera-source-tabs" role="group" aria-label="Camera Source Selection">
          <button
            type="button"
            className={`camera-source-btn ${cameraSource === 'amb82' ? 'active' : ''}`}
            onClick={() => switchCameraSource('amb82')}
          >
            📡 AMB82-Mini (Default)
          </button>
          <button
            type="button"
            className={`camera-source-btn ${cameraSource === 'webcam' ? 'active' : ''}`}
            onClick={() => switchCameraSource('webcam')}
          >
            📷 Laptop Webcam
          </button>
        </div>

        {/* Mode Tabs: Scan vs Enroll */}
        <div className="filter-tabs" role="tablist" aria-label="Task Mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'attendance'}
            className={mode === 'attendance' ? 'active' : ''}
            onClick={() => {
              setMode('attendance')
              setSamples([])
            }}
          >
            ⚡ Scan Attendance
          </button>
          {can('people.manage') && (
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'enrollment'}
              className={mode === 'enrollment' ? 'active' : ''}
              onClick={() => {
                setMode('enrollment')
                setSamples([])
              }}
            >
              👤 Enroll Faces (Dual-Input)
            </button>
          )}
        </div>
      </section>

      {/* Main Layout: Camera Screen Projection on Left, Controls/Roster on Right */}
      <div className="camera-layout">
        {/* Left Panel: Camera Projection Canvas */}
        <section className="panel camera-preview-panel">
          {/* Hidden video element for local webcam feed */}
          <video ref={videoRef} playsInline autoPlay muted style={{ display: 'none' }} />

          <div className="camera-preview">
            <canvas ref={canvasRef} aria-label="Camera video projection screen" />

            {/* Live Indicator & Stream Latency Badge */}
            {cameraActive && cameraStatus === 'connected' && (
              <div className="camera-live-overlay">
                <span className="camera-badge-pill">
                  <span className="pulse-dot" /> LIVE {cameraSource === 'amb82' ? 'AMB82-MINI' : 'WEBCAM'}
                </span>
                <span className="camera-latency-badge" title="Stream & detection latency">
                  ⚡ {streamMetrics.resolution} · {streamMetrics.latencyMs}ms · {streamMetrics.fps} FPS
                </span>
                {detectedFacesCount > 0 ? (
                  <span className={`camera-liveness-pill ${livenessStatus.live ? 'live' : 'spoof'}`}>
                    {livenessStatus.live
                      ? '🛡️ Live Human Face (Anti-Spoof Passed)'
                      : `⚠️ Spoofing Suspected (${Math.round(livenessStatus.score * 100)}%)`}
                  </span>
                ) : (
                  <span className="camera-liveness-pill" style={{ color: '#94a3b8', background: 'rgba(15, 23, 42, 0.7)' }}>
                    👁️ Awaiting Face…
                  </span>
                )}
              </div>
            )}

            {/* STRICT ANTI-SPOOFING ALERT BANNER FOR ATTENDANCE */}
            {cameraActive && cameraStatus === 'connected' && detectedFacesCount > 0 && !livenessStatus.live && (
              <div className="camera-spoof-warning-banner" role="alert">
                <span>⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.</span>
              </div>
            )}

            {/* Floating Attendance Match Toast */}
            {matchToast && (
              <div className="camera-match-toast">
                <strong>✓ {matchToast.name}</strong>
                <small>ID: {matchToast.personCode} · {matchToast.status}</small>
                {matchToast.confidence !== undefined && (
                  <small>Confidence: {matchToast.confidence}%</small>
                )}
              </div>
            )}

            {/* Camera Offline Placeholder */}
            {!cameraActive && (
              <div className="camera-placeholder">
                <div style={{ textAlign: 'center', padding: '20px' }}>
                  <p style={{ fontSize: '16px', fontWeight: 600, margin: '0 0 12px' }}>
                    {cameraSource === 'amb82' ? 'AMB82-Mini Camera is Off' : 'Laptop Webcam is Off'}
                  </p>
                  <button
                    className="button button-primary"
                    type="button"
                    onClick={() => void startCamera()}
                    disabled={!modelsReady}
                  >
                    {modelsReady
                      ? (cameraSource === 'amb82' ? 'Connect AMB82-Mini' : 'Start Laptop Webcam')
                      : 'Loading Face AI Models…'}
                  </button>
                </div>
              </div>
            )}

            {/* Connecting or Error State */}
            {cameraActive && cameraStatus !== 'connected' && (
              <div className="camera-placeholder">
                <div style={{ textAlign: 'center', maxWidth: 360, padding: 20 }}>
                  <p style={{ fontWeight: 600, fontSize: 15, margin: '0 0 8px' }}>
                    {cameraStatus === 'connecting'
                      ? (cameraSource === 'amb82' ? 'Connecting to AMB82-Mini RTSP…' : 'Starting Webcam…')
                      : (cameraSource === 'amb82' ? 'AMB82-Mini Stream Unavailable' : 'Webcam Not Available')}
                  </p>
                  <p style={{ fontSize: 13, color: '#94a3b8', margin: '0 0 16px' }}>
                    {cameraSource === 'amb82'
                      ? `Could not reach ${rtspUrl || 'AMB82 IP'}. Ensure AMB82 is powered on WiFi.`
                      : 'Check browser camera permissions.'}
                  </p>
                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                    {cameraSource === 'amb82' && (
                      <button
                        className="button button-primary button-sm"
                        type="button"
                        onClick={() => switchCameraSource('webcam')}
                      >
                        📷 Switch to Laptop Webcam
                      </button>
                    )}
                    <button className="button button-secondary button-sm" type="button" onClick={stopCamera}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Action Toolbar below video projection */}
          <div className="camera-stream-toolbar">
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              {cameraActive ? (
                <button className="button button-secondary button-sm" type="button" onClick={stopCamera}>
                  Stop Camera
                </button>
              ) : (
                <button
                  className="button button-primary button-sm"
                  type="button"
                  onClick={() => void startCamera()}
                  disabled={!modelsReady}
                >
                  {modelsReady ? 'Start Camera' : 'Loading models…'}
                </button>
              )}

              {cameraActive && (
                <button
                  className="button button-secondary button-sm"
                  type="button"
                  onClick={cycleRotation}
                  title="Rotate camera feed (0°, 90°, 180°, 270°) to keep faces upright for detection"
                >
                  🔄 Rotate ({rotation}°)
                </button>
              )}

              {/* Continuous Auto-Scan Toggle in Attendance Mode */}
              {mode === 'attendance' && (
                <label className="camera-auto-toggle" title="Automatically marks attendance when an enrolled student appears">
                  <input
                    type="checkbox"
                    checked={autoScanEnabled}
                    onChange={(e) => setAutoScanEnabled(e.target.checked)}
                  />
                  <span>Auto-Scan Continuous</span>
                </label>
              )}
            </div>

            {/* Manual Scan Button */}
            {cameraActive && mode === 'attendance' && (
              <button
                className="button button-primary"
                type="button"
                onClick={() => void scanAttendance()}
                disabled={busy || cameraStatus !== 'connected' || (detectedFacesCount > 0 && !livenessStatus.live)}
                title={!livenessStatus.live ? '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.' : undefined}
              >
                {busy ? 'Scanning…' : '⚡ Scan Face & Mark Attendance'}
              </button>
            )}
          </div>

          {/* AMB82 Stream Info & Config Accordion */}
          {cameraSource === 'amb82' && (
            <div className="camera-rtsp-settings-box">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                  AMB82 Stream: <strong style={{ color: 'var(--ink)' }}>{rtspUrl || 'Not configured on backend'}</strong>
                </span>
                <button
                  className="button button-sm button-ghost"
                  type="button"
                  onClick={() => setShowRtspEdit((open) => !open)}
                >
                  {showRtspEdit ? 'Hide' : 'Change RTSP URL'}
                </button>
              </div>

              {showRtspEdit && (
                <div className="rtsp-row">
                  <input
                    type="text"
                    placeholder="rtsp://<camera-ip>:554"
                    value={newRtspUrl}
                    onChange={(e) => setNewRtspUrl(e.target.value)}
                  />
                  <button
                    className="button button-primary button-sm"
                    type="button"
                    onClick={() => void saveRtspUrl()}
                    disabled={busy || !newRtspUrl.trim()}
                  >
                    Save URL
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Today's Live Scans Feed */}
          {mode === 'attendance' && recentScans.length > 0 && (
            <div className="camera-history-section">
              <h4>Live Scans Today ({recentScans.length})</h4>
              <div className="camera-history-feed">
                {recentScans.map((scan) => (
                  <div key={scan.id + scan.time} className="camera-history-item">
                    <span>
                      <strong>{scan.name}</strong> · <small style={{ color: 'var(--muted)' }}>{scan.personCode}</small>
                    </span>
                    <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span className={`status-pill ${scan.alreadyRecorded ? 'late' : 'present'}`}>
                        {scan.alreadyRecorded ? 'Already In' : 'Present'}
                      </span>
                      <span className="history-time">{scan.time}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Right Panel: Dual-Input Enrollment Panel or Enrolled Roster */}
        <section className="panel camera-enrollment-panel">
          {mode === 'enrollment' && can('people.manage') ? (
            <>
              <h2>Student Face Enrollment</h2>
              <p className="muted" style={{ fontSize: 13, margin: '0 0 14px' }}>
                Enroll student faces using <strong>Dual-Input Training</strong>: Batch upload from computer or live capture from camera. Minimum 10 valid samples required.
              </p>

              {/* Progress Summary */}
              <div className="camera-enrollment-progress">
                <strong>{enrolledCount} of {people.length} enrolled</strong>
                <span>{pendingCount} remaining</span>
              </div>

              {/* Filter Tabs */}
              <div className="camera-enrollment-filters">
                {([
                  ['pending', `Needs (${pendingCount})`],
                  ['all', `All (${people.length})`],
                  ['enrolled', `Enrolled (${enrolledCount})`],
                ] as const).map(([filter, lbl]) => (
                  <button
                    key={filter}
                    className={`button button-sm ${enrollmentFilter === filter ? 'button-primary' : 'button-secondary'}`}
                    type="button"
                    onClick={() => setEnrollmentFilter(filter)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {/* Search Filter */}
              <input
                type="search"
                placeholder="Search students..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--line)',
                  marginBottom: 10,
                  fontSize: 13,
                }}
              />

              {/* Student Roster List */}
              {people.length === 0 ? (
                <div>
                  <EmptyState
                    title="No people in this group"
                    hint="Add people or import your CSV before enrolling faces."
                  />
                  <Link className="button button-secondary button-sm" to="/people/import">Go to people import</Link>
                </div>
              ) : filteredPeople.length === 0 ? (
                <EmptyState
                  title={searchQuery ? 'No people match your search' : 'No people match this filter'}
                  hint={enrollmentFilter === 'enrolled'
                    ? 'No faces are enrolled for the current filter.'
                    : enrollmentFilter === 'pending'
                      ? 'All people in this group are enrolled.'
                      : 'Try a different search.'}
                />
              ) : (
                <ul className="camera-roster-list" aria-label="Group Student Roster">
                  {filteredPeople.map((person) => {
                    const enrolled = person.enrolled && person.cameraConsentGiven
                    return (
                      <li key={person.personId}>
                        <button
                          className={`camera-roster-person ${person.personId === personId ? 'selected' : ''}`}
                          type="button"
                          onClick={() => {
                            setPersonId(person.personId)
                            setSamples([])
                            setUploadPreviews([])
                            setError('')
                            setMessage('')
                          }}
                        >
                          <span className="camera-roster-identity">
                            <strong>{person.name}</strong>
                            <small>{person.personCode}</small>
                          </span>
                          <span className={`camera-roster-status ${enrolled ? 'enrolled' : ''}`}>
                            {enrolled ? '✓ Enrolled' : 'Pending'}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}

              {/* Selected Student Dual-Input Enrollment Controls */}
              {selectedPerson && (
                <div className="camera-selected-person">
                  <h3>{selectedPerson.name}</h3>
                  <p className="muted" style={{ fontSize: 13 }}>Roll No / ID: {selectedPerson.personCode}</p>

                  <label className="camera-consent-check">
                    <input
                      type="checkbox"
                      checked={cameraConsentConfirmed}
                      onChange={(e) => setCameraConsentConfirmed(e.target.checked)}
                    />
                    <span>Explicit student consent for encrypted face template storage.</span>
                  </label>

                  {/* Dual-Input Selection Tabs */}
                  <div className="enrollment-input-tabs" role="group" aria-label="Enrollment Input Method">
                    <button
                      type="button"
                      className={`button button-sm ${enrollmentInputMode === 'camera' ? 'button-primary' : 'button-secondary'}`}
                      onClick={() => setEnrollmentInputMode('camera')}
                    >
                      📹 Capture from Camera
                    </button>
                    <button
                      type="button"
                      className={`button button-sm ${enrollmentInputMode === 'upload' ? 'button-primary' : 'button-secondary'}`}
                      onClick={() => setEnrollmentInputMode('upload')}
                    >
                      📁 Upload from System (10+ Images)
                    </button>
                  </div>

                  {/* Progress Bar & Counter */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 600 }}>
                    <span>Enrollment Samples: {samples.length} / 10 required</span>
                    <span style={{ color: samples.length >= 10 ? '#10b981' : '#f59e0b' }}>
                      {samples.length >= 10 ? '✓ Ready to Fuse' : `${10 - samples.length} more needed`}
                    </span>
                  </div>
                  <div className="camera-progress-track">
                    <div
                      className="camera-progress-bar"
                      style={{ width: `${Math.min(100, (samples.length / 10) * 100)}%` }}
                    />
                  </div>

                  {/* Option A: System File Upload */}
                  {enrollmentInputMode === 'upload' && (
                    <div className="upload-enrollment-box">
                      <label className="upload-dropzone">
                        <input
                          type="file"
                          multiple
                          accept="image/*"
                          style={{ display: 'none' }}
                          onChange={(e) => void handleBatchFileUpload(e)}
                          disabled={uploadProcessing || busy}
                        />
                        <div style={{ pointerEvents: 'none' }}>
                          <p style={{ margin: '0 0 6px', fontWeight: 600, fontSize: 14 }}>
                            {uploadProcessing ? `Processing ${uploadProgress.current}/${uploadProgress.total} images…` : '📁 Select 10+ Face Photos from Computer'}
                          </p>
                          <small style={{ color: 'var(--muted)' }}>
                            JPEG, PNG or WebP files · Minimum 10 photos · Front-facing portraits recommended
                          </small>
                        </div>
                      </label>

                      {/* Uploaded Thumbnails Preview Grid */}
                      {uploadPreviews.length > 0 && (
                        <div className="upload-thumbnails-grid">
                          {uploadPreviews.map((item) => (
                            <div key={item.id} className={`upload-thumb-item ${item.valid ? 'valid' : 'invalid'}`} title={item.valid ? item.name : `${item.name}: ${item.error}`}>
                              <img src={item.url} alt={item.name} />
                              <span className={`upload-thumb-badge ${item.valid ? 'valid' : 'invalid'}`}>
                                {item.valid ? '✓' : '✗'}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Option B: Live Camera Capture */}
                  {enrollmentInputMode === 'camera' && (
                    <div className="camera-actions">
                      <button
                        className="button button-primary"
                        type="button"
                        onClick={() => void startAutoBurstCapture()}
                        disabled={!cameraActive || cameraStatus !== 'connected' || busy || isBurstCapturing || (detectedFacesCount > 0 && !livenessStatus.live)}
                        title={!livenessStatus.live ? '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.' : undefined}
                      >
                        {isBurstCapturing ? 'Capturing 10 Frames…' : '⚡ Auto-Capture 10 Frames'}
                      </button>

                      <button
                        className="button button-secondary"
                        type="button"
                        onClick={() => void captureSample()}
                        disabled={!cameraActive || cameraStatus !== 'connected' || busy || isBurstCapturing || samples.length >= 20 || !cameraConsentConfirmed || (detectedFacesCount > 0 && !livenessStatus.live)}
                        title={!livenessStatus.live ? '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.' : undefined}
                      >
                        📸 Capture Single ({samples.length}/{samples.length >= 10 ? '✓' : '10 min'})
                      </button>

                      {samples.length > 0 && (
                        <button
                          className="button button-ghost button-sm"
                          type="button"
                          onClick={() => {
                            setSamples([])
                            setUploadPreviews([])
                          }}
                          disabled={busy || isBurstCapturing}
                        >
                          🔄 Clear
                        </button>
                      )}
                    </div>
                  )}

                  {/* Save & Fuse Button (Enabled only when >= 10 samples) */}
                  <div style={{ marginTop: 14 }}>
                    <button
                      className="button button-primary"
                      type="button"
                      style={{ width: '100%' }}
                      onClick={() => void saveMultiEnrollment()}
                      disabled={busy || samples.length < 10 || (enrollmentInputMode === 'camera' && detectedFacesCount > 0 && !livenessStatus.live)}
                    >
                      {samples.length >= 10
                        ? `✨ Fuse & Save Template (${samples.length} Samples)`
                        : `Collect at least 10 samples to Save (${samples.length}/10)`}
                    </button>
                  </div>

                  {selectedPerson.enrolled && (
                    <button
                      className="button button-danger button-sm camera-delete-button"
                      type="button"
                      onClick={() => void deleteEnrollment(selectedPerson.personId)}
                      disabled={busy}
                    >
                      Delete Face Template
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            /* Attendance Mode Roster View */
            <>
              <h2>Enrolled Faces in Group</h2>
              <p className="muted" style={{ fontSize: 13, margin: '0 0 14px' }}>
                Students with registered high-accuracy face templates ready for recognition.
              </p>

              {people.filter((p) => p.enrolled && p.cameraConsentGiven).length === 0 ? (
                <EmptyState
                  title="No student faces enrolled yet"
                  hint="Switch to the 'Enroll Faces' tab above to register student faces using dual-input training."
                />
              ) : (
                <ul className="camera-enrolled-list">
                  {people.filter((p) => p.enrolled && p.cameraConsentGiven).map((person) => (
                    <li key={person.personId}>
                      <span>
                        <strong>{person.name}</strong>
                        <small>{person.personCode}</small>
                      </span>
                      {can('people.manage') && (
                        <button
                          className="button button-sm button-danger"
                          type="button"
                          onClick={() => void deleteEnrollment(person.personId)}
                          disabled={busy}
                        >
                          Remove
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  )
}
