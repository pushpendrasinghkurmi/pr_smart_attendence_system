require('dotenv').config()
const mongoose = require('mongoose')

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/attendance'

async function inspect() {
  console.log(`\nConnecting to: ${MONGODB_URI}...`)
  await mongoose.connect(MONGODB_URI)
  console.log('✓ Connected to MongoDB!\n')

  const db = mongoose.connection.db
  const collections = await db.listCollections().toArray()

  console.log('--- DATABASE COLLECTIONS SUMMARY ---')
  for (const col of collections.sort((a, b) => a.name.localeCompare(b.name))) {
    const count = await db.collection(col.name).countDocuments()
    console.log(`• ${col.name.padEnd(25)} : ${count} document(s)`)
  }

  // Recent Attendance Records
  const attendances = await db.collection('attendancerecords')
    .find({})
    .sort({ _id: -1 })
    .limit(5)
    .toArray()

  if (attendances.length > 0) {
    console.log('\n--- RECENT ATTENDANCE RECORDS (Latest 5) ---')
    attendances.forEach((a, i) => {
      console.log(`[${i + 1}] Person ID: ${a.personId} | Date: ${a.localDate} | Status: ${a.status} | Source: ${a.source || 'camera'}`)
    })
  }

  // Registered People
  const people = await db.collection('people')
    .find({})
    .limit(5)
    .toArray()

  if (people.length > 0) {
    console.log('\n--- SAMPLE REGISTERED PEOPLE ---')
    people.forEach((p, i) => {
      console.log(`[${i + 1}] ${p.name || 'Unnamed'} (${p.personCode || 'N/A'}) - Consent: ${p.cameraConsentGiven ? 'Yes' : 'No'}`)
    })
  }

  console.log('\nDone.')
  await mongoose.disconnect()
}

inspect().catch((err) => {
  console.error('Database connection failed:', err.message)
  process.exit(1)
})

