const express = require('express')
const mongoose = require('mongoose')
const rateLimit = require('express-rate-limit')
const AttendanceRecord = require('../models/AttendanceRecord')
const ScanEvent = require('../models/ScanEvent')
const Group = require('../models/Group')
const Person = require('../models/Person')
const AuditEvent = require('../models/AuditEvent')
const CameraFaceTemplate = require('../models/CameraFaceTemplate')
const { HttpError } = require('../lib/httpError')
const { createAuthenticate } = require('../middleware/authenticate')
const { requirePermission, requireAnyPermission } = require('../middleware/authorize')
const { dateInTimezone } = require('../services/deviceAttendance')
const { createSupabaseFaceTemplateStore } = require('../services/supabaseFaceTemplates')
const {
  decryptDescriptors,
  encryptDescriptors,
  findBestMatch,
  validateDescriptor,
  validateDescriptors,
} = require('../services/cameraFaceTemplates')
const {
  validateLiveness,
  LIVENESS_SECURITY_THRESHOLD,
} = require('../services/livenessDetector')

function assertPersonGroupScope(person, membership) {
  if (membership.groupIds?.length &&
    !membership.groupIds.some((groupId) => groupId.toString() === person.groupId.toString())) {
    throw new HttpError(403, 'FORBIDDEN', 'You do not have access to this person.')
  }
}

async function writeCameraAudit(req, action, entityType, entityId, detail) {
  await AuditEvent.create({
    organizationId: req.auth.organization._id,
    actorUserId: req.auth.user._id,
    action,
    entityType,
    entityId: entityId.toString(),
    detail,
    requestId: req.requestId,
  })
}

function createCameraRouter({
  config,
  faceTemplateStore = createSupabaseFaceTemplateStore({ config }),
  cameraFrameSource = {
    getLatestFrame() {
      throw new HttpError(503, 'AMB82_STREAM_NOT_CONFIGURED', 'Configure AMB82_RTSP_URL in the backend environment.')
    },
    getUrl() {
      return config.amb82RtspUrl || null
    },
    setUrl() {},
  },
}) {
  const router = express.Router()
  const authenticate = createAuthenticate({ config })
  const recognitionLimit = rateLimit({
    windowMs: 60 * 1000,
    limit: 600, // Elevated for real-time 0.3s continuous camera scanning without 429 errors
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(new HttpError(429, 'RATE_LIMITED', 'Too many camera scans. Try again shortly.')),
  })

  function invalidateTemplateCache() {}

  async function getGroupTemplatesAndPeople(orgId, groupId) {
    const people = await Person.find({
      organizationId: orgId,
      groupId,
      status: 'ACTIVE',
      cameraConsentGiven: true,
    }).select('_id name personCode')

    let templates = []
    try {
      templates = await faceTemplateStore.listForPeople(
        orgId,
        people.map((person) => person._id),
      )
    } catch {
      const localTemplates = await CameraFaceTemplate.find({
        organizationId: orgId,
        personId: { $in: people.map((p) => p._id) },
      }).select('+ciphertext +iv +tag')
      templates = localTemplates.map((t) => ({
        organizationId: t.organizationId.toString(),
        personId: t.personId.toString(),
        ciphertext: t.ciphertext,
        iv: t.iv,
        tag: t.tag,
        modelVersion: t.modelVersion,
        enrolledByUserId: t.enrolledByUserId.toString(),
        enrolledAt: t.enrolledAt.toISOString(),
      }))
    }

    const decryptedTemplates = templates.map((template) => ({
      personId: template.personId,
      descriptors: decryptDescriptors(template, {
        organizationId: orgId,
        personId: template.personId,
        config,
      }),
    }))

    return { people, decryptedTemplates }
  }

  async function getOrgTemplatesAndPeople(orgId) {
    const people = await Person.find({
      organizationId: orgId,
      status: 'ACTIVE',
      cameraConsentGiven: true,
    }).select('_id name personCode groupId')

    let templates = []
    try {
      templates = await faceTemplateStore.listForPeople(
        orgId,
        people.map((person) => person._id),
      )
    } catch {
      const localTemplates = await CameraFaceTemplate.find({
        organizationId: orgId,
        personId: { $in: people.map((p) => p._id) },
      }).select('+ciphertext +iv +tag')
      templates = localTemplates.map((t) => ({
        organizationId: t.organizationId.toString(),
        personId: t.personId.toString(),
        ciphertext: t.ciphertext,
        iv: t.iv,
        tag: t.tag,
        modelVersion: t.modelVersion,
        enrolledByUserId: t.enrolledByUserId.toString(),
        enrolledAt: t.enrolledAt.toISOString(),
      }))
    }

    const decryptedTemplates = templates.map((template) => ({
      personId: template.personId,
      descriptors: decryptDescriptors(template, {
        organizationId: orgId,
        personId: template.personId,
        config,
      }),
    }))

    return { people, decryptedTemplates }
  }

  router.get('/camera/amb82/config', authenticate, requireAnyPermission('devices.manage', 'attendance.view', 'attendance.correct'), (_req, res) => {
    const currentUrl = cameraFrameSource.getUrl ? cameraFrameSource.getUrl() : (config.amb82RtspUrl || null)
    res.json({
      data: {
        url: currentUrl,
        configured: Boolean(currentUrl),
      },
    })
  })

  router.post('/camera/amb82/config', authenticate, requireAnyPermission('devices.manage', 'settings.manage'), (req, res) => {
    const { url } = req.body || {}
    if (typeof url !== 'string' || !url.trim()) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid RTSP URL is required.')
    }
    const trimmed = url.trim()
    try {
      const parsed = new URL(trimmed)
      if (!['rtsp:', 'rtsps:'].includes(parsed.protocol) || !parsed.hostname) throw new Error()
    } catch {
      throw new HttpError(400, 'VALIDATION_ERROR', 'AMB82_RTSP_URL must be a valid rtsp:// or rtsps:// URL.')
    }
    if (typeof cameraFrameSource.setUrl === 'function') {
      cameraFrameSource.setUrl(trimmed)
    }
    res.json({
      data: {
        url: trimmed,
        configured: true,
      },
      meta: { requestId: req.requestId },
    })
  })

  router.get('/camera/amb82/frame', authenticate, requireAnyPermission('devices.manage', 'attendance.view', 'attendance.correct', 'live.view'), (_req, res) => {
    const frame = cameraFrameSource.getLatestFrame()
    const lastTime = typeof cameraFrameSource.getLastFrameTime === 'function' ? cameraFrameSource.getLastFrameTime() : 0
    const latency = lastTime ? Math.max(0, Date.now() - lastTime) : 0
    res.set('Cache-Control', 'no-store')
    res.set('X-Stream-Latency-Ms', String(latency))
    res.set('X-Stream-Resolution', '640x480')
    res.type('image/jpeg').send(frame)
  })

  router.get('/camera/templates', authenticate, requireAnyPermission('devices.manage', 'people.view', 'attendance.view', 'attendance.correct'), async (req, res) => {
    const { groupId } = req.query
    if (typeof groupId !== 'string' || !mongoose.isValidObjectId(groupId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid groupId is required.')
    }
    if (req.auth.membership.groupIds?.length &&
      !req.auth.membership.groupIds.some((id) => id.toString() === groupId)) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have access to this group.')
    }
    const group = await Group.findOne({
      _id: groupId,
      organizationId: req.auth.organization._id,
      status: 'ACTIVE',
    })
    if (!group) throw new HttpError(404, 'NOT_FOUND', 'The requested group was not found.')
    const people = await Person.find({
      organizationId: req.auth.organization._id,
      groupId,
      status: 'ACTIVE',
    }).select('_id name personCode consentGiven cameraConsentGiven')
    let enrolledIds = new Set()
    try {
      enrolledIds = new Set(await faceTemplateStore.listPersonIds(
        req.auth.organization._id,
        people.map((person) => person._id),
      ))
    } catch {
      const localTemplates = await CameraFaceTemplate.find({
        organizationId: req.auth.organization._id,
        personId: { $in: people.map((p) => p._id) },
      }).select('personId')
      enrolledIds = new Set(localTemplates.map((t) => t.personId.toString()))
    }
    res.json({
      data: people.map((person) => ({
        personId: person._id.toString(),
        name: person.name,
        personCode: person.personCode,
        consentGiven: person.consentGiven,
        cameraConsentGiven: person.cameraConsentGiven,
        enrolled: enrolledIds.has(person._id.toString()),
      })),
      meta: { requestId: req.requestId },
    })
  })

  router.post('/camera/templates', authenticate, requireAnyPermission('devices.manage', 'people.manage'), async (req, res) => {
    const { personId, descriptors, cameraConsentConfirmed, liveness } = req.body || {}
    if (typeof personId !== 'string' || !mongoose.isValidObjectId(personId) ||
      !validateDescriptors(descriptors) ||
      (cameraConsentConfirmed !== undefined && typeof cameraConsentConfirmed !== 'boolean')) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid personId, 1–20 face descriptors, and optional consent confirmation are required.')
    }
    if (liveness) {
      const livenessResult = validateLiveness(liveness)
      if (!livenessResult.valid) {
        await writeCameraAudit(
          req,
          'camera.spoof_detected',
          'CameraSecurity',
          personId,
          `Anti-spoofing rejected enrollment: score ${livenessResult.score.toFixed(2)} (< ${LIVENESS_SECURITY_THRESHOLD.toFixed(2)}). Reason: ${livenessResult.reason}.`,
        )
        throw new HttpError(403, 'SPOOFING_DETECTED', '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      }
    }
    const person = await Person.findOne({
      _id: personId,
      organizationId: req.auth.organization._id,
    })
    if (!person) throw new HttpError(404, 'NOT_FOUND', 'The requested person was not found.')
    assertPersonGroupScope(person, req.auth.membership)
    if (person.status !== 'ACTIVE') {
      throw new HttpError(409, 'PERSON_INACTIVE', 'Only active people can be enrolled.')
    }
    if (!person.cameraConsentGiven && cameraConsentConfirmed !== true) {
      throw new HttpError(403, 'CAMERA_CONSENT_REQUIRED', 'Explicit consent to encrypted server-side face-template storage is required.')
    }
    const encrypted = encryptDescriptors(descriptors, {
      organizationId: req.auth.organization._id,
      personId: person._id,
      config,
    })
    if (!person.cameraConsentGiven) {
      person.cameraConsentGiven = true
      person.cameraConsentGivenAt = new Date()
      person.cameraConsentSource = 'AMB82_RTSP_RECORDED'
      person.cameraConsentHistory.push({
        given: true,
        actorUserId: req.auth.user._id,
        source: 'AMB82_RTSP_RECORDED',
      })
      await person.save()
    }
    let template
    try {
      template = await faceTemplateStore.upsert({
        organizationId: req.auth.organization._id,
        personId: person._id,
        ...encrypted,
        enrolledByUserId: req.auth.user._id,
        enrolledAt: new Date(),
      })
    } catch {
      const localUpdated = await CameraFaceTemplate.findOneAndUpdate(
        { organizationId: req.auth.organization._id, personId: person._id },
        {
          organizationId: req.auth.organization._id,
          personId: person._id,
          ...encrypted,
          enrolledByUserId: req.auth.user._id,
          enrolledAt: new Date(),
        },
        { upsert: true, returnDocument: 'after' },
      )
      template = {
        personId: localUpdated.personId.toString(),
        enrolledAt: localUpdated.enrolledAt.toISOString(),
      }
    }
    // Mirror to local MongoDB for hybrid reliability
    await CameraFaceTemplate.findOneAndUpdate(
      { organizationId: req.auth.organization._id, personId: person._id },
      {
        organizationId: req.auth.organization._id,
        personId: person._id,
        ...encrypted,
        enrolledByUserId: req.auth.user._id,
        enrolledAt: new Date(),
      },
      { upsert: true },
    ).catch(() => {})
    invalidateTemplateCache(req.auth.organization._id)
    await writeCameraAudit(req, 'camera.template.enrolled', 'Person', person._id, 'Encrypted face template enrolled or replaced.')
    res.status(201).json({
      data: { personId: template.personId, enrolledAt: new Date(template.enrolledAt).toISOString() },
      meta: { requestId: req.requestId },
    })
  })

  router.delete('/camera/templates/:personId', authenticate, requireAnyPermission('devices.manage', 'people.manage'), async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.personId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid personId is required.')
    }
    const person = await Person.findOne({
      _id: req.params.personId,
      organizationId: req.auth.organization._id,
    })
    if (!person) throw new HttpError(404, 'NOT_FOUND', 'The requested person was not found.')
    assertPersonGroupScope(person, req.auth.membership)
    try {
      await faceTemplateStore.deleteForPerson(req.auth.organization._id, person._id)
    } catch {
      // ignore
    }
    await CameraFaceTemplate.deleteOne({ organizationId: req.auth.organization._id, personId: person._id }).catch(() => {})
    invalidateTemplateCache(req.auth.organization._id)
    await writeCameraAudit(req, 'camera.template.deleted', 'Person', person._id, 'Encrypted face template deleted by an authorized admin.')
    res.json({ data: { personId: person._id.toString(), deleted: true }, meta: { requestId: req.requestId } })
  })

  router.post('/camera/recognize', authenticate, requireAnyPermission('devices.manage', 'attendance.correct', 'attendance.view'), recognitionLimit, async (req, res) => {
    const { groupId, descriptor, liveness } = req.body || {}
    if (typeof groupId !== 'string' || !mongoose.isValidObjectId(groupId) || !validateDescriptor(descriptor)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid groupId and face descriptor are required.')
    }
    if (liveness) {
      const livenessResult = validateLiveness(liveness)
      if (!livenessResult.valid) {
        await writeCameraAudit(
          req,
          'camera.spoof_detected',
          'CameraSecurity',
          req.auth.user._id,
          `Anti-spoofing rejected recognition scan: score ${livenessResult.score.toFixed(2)} (< ${LIVENESS_SECURITY_THRESHOLD.toFixed(2)}). Reason: ${livenessResult.reason}.`,
        )
        throw new HttpError(403, 'SPOOFING_DETECTED', '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
      }
    }
    if (req.auth.membership.groupIds?.length &&
      !req.auth.membership.groupIds.some((id) => id.toString() === groupId)) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have access to this group.')
    }
    const group = await Group.findOne({
      _id: groupId,
      organizationId: req.auth.organization._id,
      status: 'ACTIVE',
    })
    if (!group) throw new HttpError(404, 'NOT_FOUND', 'The requested group was not found.')

    const { people: groupPeople, decryptedTemplates: groupTemplates } = await getGroupTemplatesAndPeople(req.auth.organization._id, groupId)
    let match = findBestMatch(descriptor, groupTemplates)
    let person = match.matched ? groupPeople.find((item) => item._id.toString() === match.personId) : null

    // Organization-wide fallback: if not matched in the specific group, check other active enrolled students in the tenant
    if (!person && (!req.auth.membership.groupIds?.length || req.auth.membership.groupIds.length > 1)) {
      const { people: orgPeople, decryptedTemplates: orgTemplates } = await getOrgTemplatesAndPeople(req.auth.organization._id)
      const orgMatch = findBestMatch(descriptor, orgTemplates)
      if (orgMatch.matched) {
        const candidate = orgPeople.find((item) => item._id.toString() === orgMatch.personId)
        if (candidate && (!req.auth.membership.groupIds?.length || req.auth.membership.groupIds.some((id) => id.toString() === candidate.groupId?.toString()))) {
          match = orgMatch
          person = candidate
        }
      }
    }

    if (!match.matched || !person) {
      return res.json({
        data: { matched: false, reason: match.reason || 'NO_MATCH' },
        meta: { requestId: req.requestId },
      })
    }
    const date = dateInTimezone(new Date(), req.auth.organization.settings.timezone || 'UTC')
    let record = await AttendanceRecord.findOne({
      organizationId: req.auth.organization._id,
      personId: person._id,
      date,
      scheduleId: null,
    })
    let alreadyRecorded = Boolean(record)
    if (!record) {
      try {
        record = await AttendanceRecord.create({
          organizationId: req.auth.organization._id,
          personId: person._id,
          date,
          status: 'PRESENT',
          firstIn: new Date(),
          source: 'CAMERA',
        })
      } catch (error) {
        if (error?.code !== 11000) throw error
        record = await AttendanceRecord.findOne({
          organizationId: req.auth.organization._id,
          personId: person._id,
          date,
          scheduleId: null,
        })
        if (!record) throw error
        alreadyRecorded = true
      }
    }

    if (record.source === 'CAMERA') {
      const eventId = `camera:${record._id.toString()}`
      await ScanEvent.updateOne(
        { organizationId: req.auth.organization._id, eventId },
        {
          $setOnInsert: {
            organizationId: req.auth.organization._id,
            eventId,
            source: 'CAMERA',
            deviceId: null,
            personId: person._id,
            sourcePersonCode: person.personCode,
            rawLabel: person.name,
            confidence: match.confidence,
            scannedAt: record.firstIn || new Date(),
            receivedAt: new Date(),
            result: 'ACCEPTED',
            direction: 'IN',
            resolution: { status: 'RESOLVED' },
          },
        },
        { upsert: true },
      )
    }

    await writeCameraAudit(
      req,
      alreadyRecorded ? 'camera.attendance.duplicate' : 'camera.attendance.recorded',
      'AttendanceRecord',
      record._id,
      `Camera recognition ${alreadyRecorded ? 'found existing attendance' : 'recorded attendance'}; confidence ${match.confidence.toFixed(3)}.`,
    )
    res.json({
      data: {
        matched: true,
        person: { id: person._id.toString(), name: person.name, personCode: person.personCode },
        confidence: match.confidence,
        attendance: {
          id: record._id.toString(),
          date: record.date,
          status: record.status,
          alreadyRecorded,
        },
      },
      meta: { requestId: req.requestId },
    })
  })

  router.post('/camera/recognize-multi', authenticate, requireAnyPermission('devices.manage', 'attendance.correct', 'attendance.view'), recognitionLimit, async (req, res) => {
    const { groupId, descriptors, liveness } = req.body || {}
    if (typeof groupId !== 'string' || !mongoose.isValidObjectId(groupId) ||
      !Array.isArray(descriptors) || descriptors.length === 0 || descriptors.length > 10 ||
      !descriptors.every(validateDescriptor)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'A valid groupId and 1–10 face descriptors array are required.')
    }
    if (liveness) {
      const livenessList = Array.isArray(liveness) ? liveness : [liveness]
      for (const item of livenessList) {
        const livenessResult = validateLiveness(item)
        if (!livenessResult.valid) {
          await writeCameraAudit(
            req,
            'camera.spoof_detected',
            'CameraSecurity',
            req.auth.user._id,
            `Anti-spoofing rejected multi-face recognition scan: score ${livenessResult.score.toFixed(2)} (< ${LIVENESS_SECURITY_THRESHOLD.toFixed(2)}). Reason: ${livenessResult.reason}.`,
          )
          throw new HttpError(403, 'SPOOFING_DETECTED', '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.')
        }
      }
    }
    if (req.auth.membership.groupIds?.length &&
      !req.auth.membership.groupIds.some((id) => id.toString() === groupId)) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have access to this group.')
    }
    const group = await Group.findOne({
      _id: groupId,
      organizationId: req.auth.organization._id,
      status: 'ACTIVE',
    })
    if (!group) throw new HttpError(404, 'NOT_FOUND', 'The requested group was not found.')

    const { people: groupPeople, decryptedTemplates: groupTemplates } = await getGroupTemplatesAndPeople(req.auth.organization._id, groupId)
    let orgData = null

    const results = []
    for (const descriptor of descriptors) {
      let match = findBestMatch(descriptor, groupTemplates)
      let person = match.matched ? groupPeople.find((item) => item._id.toString() === match.personId) : null

      if (!person && (!req.auth.membership.groupIds?.length || req.auth.membership.groupIds.length > 1)) {
        if (!orgData) {
          orgData = await getOrgTemplatesAndPeople(req.auth.organization._id)
        }
        const orgMatch = findBestMatch(descriptor, orgData.decryptedTemplates)
        if (orgMatch.matched) {
          const candidate = orgData.people.find((item) => item._id.toString() === orgMatch.personId)
          if (candidate && (!req.auth.membership.groupIds?.length || req.auth.membership.groupIds.some((id) => id.toString() === candidate.groupId?.toString()))) {
            match = orgMatch
            person = candidate
          }
        }
      }

      if (!match.matched || !person) {
        results.push({ matched: false, reason: match.reason || 'NO_MATCH' })
        continue
      }

      const date = dateInTimezone(new Date(), req.auth.organization.settings.timezone || 'UTC')
      let record = await AttendanceRecord.findOne({
        organizationId: req.auth.organization._id,
        personId: person._id,
        date,
        scheduleId: null,
      })
      let alreadyRecorded = Boolean(record)
      if (!record) {
        try {
          record = await AttendanceRecord.create({
            organizationId: req.auth.organization._id,
            personId: person._id,
            date,
            status: 'PRESENT',
            firstIn: new Date(),
            source: 'CAMERA',
          })
        } catch (error) {
          if (error?.code !== 11000) throw error
          record = await AttendanceRecord.findOne({
            organizationId: req.auth.organization._id,
            personId: person._id,
            date,
            scheduleId: null,
          })
          if (!record) throw error
          alreadyRecorded = true
        }
      }

      if (record.source === 'CAMERA') {
        const eventId = `camera:${record._id.toString()}`
        await ScanEvent.updateOne(
          { organizationId: req.auth.organization._id, eventId },
          {
            $setOnInsert: {
              organizationId: req.auth.organization._id,
              eventId,
              source: 'CAMERA',
              deviceId: null,
              personId: person._id,
              sourcePersonCode: person.personCode,
              rawLabel: person.name,
              confidence: match.confidence,
              scannedAt: record.firstIn || new Date(),
              receivedAt: new Date(),
              result: 'ACCEPTED',
              direction: 'IN',
              resolution: { status: 'RESOLVED' },
            },
          },
          { upsert: true },
        )
      }

      await writeCameraAudit(
        req,
        alreadyRecorded ? 'camera.attendance.duplicate' : 'camera.attendance.recorded',
        'AttendanceRecord',
        record._id,
        `Camera multi-recognition ${alreadyRecorded ? 'found existing attendance' : 'recorded attendance'}; confidence ${match.confidence.toFixed(3)}.`,
      )

      results.push({
        matched: true,
        person: { id: person._id.toString(), name: person.name, personCode: person.personCode },
        confidence: match.confidence,
        attendance: {
          id: record._id.toString(),
          date: record.date,
          status: record.status,
          alreadyRecorded,
        },
      })
    }

    res.json({
      data: results,
      meta: { requestId: req.requestId },
    })
  })

  router.post('/camera/liveness-check', authenticate, requireAnyPermission('devices.manage', 'attendance.correct', 'attendance.view', 'people.manage'), async (req, res) => {
    const { liveness, source = 'webcam' } = req.body || {}
    const result = validateLiveness(liveness)
    if (!result.valid) {
      await writeCameraAudit(
        req,
        'camera.spoof_detected',
        'CameraSecurity',
        req.auth.user._id,
        `Spoofing attempt detected via ${source}: score ${result.score.toFixed(2)} (< ${LIVENESS_SECURITY_THRESHOLD.toFixed(2)}). Reason: ${result.reason}.`,
      )
      return res.status(403).json({
        error: {
          code: 'SPOOFING_DETECTED',
          message: '⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.',
        },
        data: {
          live: false,
          score: result.score,
          threshold: LIVENESS_SECURITY_THRESHOLD,
          metrics: result.metrics,
          reason: result.reason,
        },
        meta: { requestId: req.requestId },
      })
    }

    res.json({
      data: {
        live: true,
        score: result.score,
        threshold: LIVENESS_SECURITY_THRESHOLD,
        metrics: result.metrics,
      },
      meta: { requestId: req.requestId },
    })
  })

  return router
}

module.exports = { createCameraRouter }
