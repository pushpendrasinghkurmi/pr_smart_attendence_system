const { HttpError } = require('../lib/httpError')

const TABLE_NAME = 'camera_face_templates'

function createSupabaseFaceTemplateStore({
  config,
  fetchImpl = globalThis.fetch,
}) {
  function ensureConfigured() {
    if (!config?.supabaseUrl || !config?.supabaseSecretKey) {
      throw new HttpError(503, 'FACE_TEMPLATE_STORAGE_DISABLED', 'Supabase credentials are not configured.')
    }
  }

  async function request(filters, { method = 'GET', body, prefer } = {}) {
    ensureConfigured()

    const url = new URL(`/rest/v1/${TABLE_NAME}`, config.supabaseUrl)
    for (const [key, value] of Object.entries(filters)) {
      url.searchParams.set(key, value)
    }

    const headers = {
      apikey: config.supabaseSecretKey,
      Authorization: `Bearer ${config.supabaseSecretKey}`,
      Accept: 'application/json',
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (prefer) headers.Prefer = prefer

    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw new HttpError(503, 'FACE_TEMPLATE_STORAGE_UNAVAILABLE', 'Face template storage is temporarily unavailable.')
    }

    if (!response.ok) {
      throw new HttpError(503, 'FACE_TEMPLATE_STORAGE_UNAVAILABLE', 'Face template storage is temporarily unavailable.')
    }

    if (response.status === 204) return null
    return response.json()
  }

  return {
    async listPersonIds(organizationId, personIds) {
      if (personIds.length === 0) return []
      const rows = await request({
        select: 'person_id',
        organization_id: `eq.${organizationId.toString()}`,
        person_id: `in.(${personIds.map((id) => id.toString()).join(',')})`,
      })
      return (rows || []).map((row) => row.person_id)
    },

    async upsert(template) {
      const row = {
        organization_id: template.organizationId.toString(),
        person_id: template.personId.toString(),
        ciphertext: template.ciphertext,
        iv: template.iv,
        tag: template.tag,
        model_version: template.modelVersion,
        enrolled_by_user_id: template.enrolledByUserId.toString(),
        enrolled_at: template.enrolledAt.toISOString(),
      }
      const results = await request({
        on_conflict: 'organization_id,person_id',
        select: 'person_id,enrolled_at',
      }, {
        method: 'POST',
        body: row,
        prefer: 'resolution=merge-duplicates,return=representation',
      })
      return {
        personId: results[0].person_id,
        enrolledAt: results[0].enrolled_at,
      }
    },

    async deleteForPerson(organizationId, personId) {
      await request({
        organization_id: `eq.${organizationId.toString()}`,
        person_id: `eq.${personId.toString()}`,
      }, {
        method: 'DELETE',
        prefer: 'return=minimal',
      })
    },

    async listForPeople(organizationId, personIds) {
      if (personIds.length === 0) return []
      const rows = await request({
        select: 'organization_id,person_id,ciphertext,iv,tag,model_version,enrolled_by_user_id,enrolled_at',
        organization_id: `eq.${organizationId.toString()}`,
        person_id: `in.(${personIds.map((id) => id.toString()).join(',')})`,
      })
      return (rows || []).map((row) => ({
        organizationId: row.organization_id,
        personId: row.person_id,
        ciphertext: row.ciphertext,
        iv: row.iv,
        tag: row.tag,
        modelVersion: row.model_version,
        enrolledByUserId: row.enrolled_by_user_id,
        enrolledAt: row.enrolled_at,
      }))
    },
  }
}

module.exports = { createSupabaseFaceTemplateStore }
