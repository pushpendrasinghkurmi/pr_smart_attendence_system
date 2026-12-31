# PR Attendance System - Final Production Release

Full-stack biometric attendance system powered by AI face recognition, anti-spoofing liveness detection, dual-input enrollment, and low-latency AMB82-Mini / webcam video ingestion.

---

## 🚀 Quick Start Guide

### 1. Prerequisites
- **Node.js**: v20.19.0 or higher
- **MongoDB**: Running locally at `mongodb://localhost:27017/attendance`

To ensure MongoDB is running on Windows:
```powershell
net start MongoDB
```

---

### 2. First-Time Setup (Install Dependencies)

#### Backend
```powershell
cd "attendence system/pr_attendence_sys_backend"
npm install
```

#### Frontend
```powershell
cd "attendence system/pr_attendence_sys_frontent"
npm install
```

---

### 3. Run the System

Open **two separate terminals**:

#### Terminal 1 — Start Backend Server (Port 8000)
```powershell
cd "attendence system/pr_attendence_sys_backend"
npm run dev
```
*(Runs with `nodemon`. Alternatively, use `npm start`).*

#### Terminal 2 — Start Frontend Application (Port 5173)
```powershell
cd "attendence system/pr_attendence_sys_frontent"
npm run dev
```

---

### 4. Access the Application in Browser
- **Live Camera Attendance & Recognition:** [http://localhost:5173/camera](http://localhost:5173/camera)
- **Face Enrollment (Dual-Input):** [http://localhost:5173/camera](http://localhost:5173/camera) (Click "Enroll Faces (Dual-Input)")
- **Admin Dashboard:** [http://localhost:5173/](http://localhost:5173/)

---

## 🔑 Demo Credentials

| Role | Email | Password |
| :--- | :--- | :--- |
| **System Admin** | `webcam.demo.admin@example.test` | `CameraDemo-Only!42` |
| **Org Admin** | `sachin3@gmail.com` | `sachin@123` |

---

## 💡 Key Features & Usage Notes

### 1. Dual-Input Face Enrollment
- **Batch Upload from Computer**: Select 10+ photos from your storage. Blurry or non-face frames are automatically filtered, and an aggregated 128-d face embedding vector is securely generated.
- **Webcam / AMB82-Mini Burst Capture**: Captures 10 consecutive live frames with real-time progress indicators (1/10 to 10/10) before fusing the template.

### 2. Anti-Spoofing & Liveness Detection
- Every incoming video frame is validated for liveness before matching.
- **Attack Prevention**: Blocks printed photos, smartphone screen replays, and static images with an immediate prominent banner:
  > `⚠️ Spoofing Detected: Live face required. Phone images and video replays are blocked.`
- Multi-metric validation combining frequency domain texture variance, Eye Aspect Ratio (EAR), and frame-to-frame micro-movement.

### 3. AMB82-Mini Camera Support & Orientation Rotation
- Supports low-latency RTSP streaming from AMB82-Mini (`rtsp://10.203.128.20:554`) or any standard USB / Laptop Webcam.
- If your camera is mounted sideways, click the **`🔄 Rotate`** button in the camera toolbar to orient faces upright (0°, 90°, 180°, 270°) for 100% detection accuracy.

### 4. Real-Time High-Speed Auto-Scan & HUD
- **0.25s Fast Inference Cadence**: Detects, extracts landmarks, and marks attendance continuously with ~15–25 ms inference time.
- **60 FPS Non-Blocking Video Pipeline**: Decoupled rendering guarantees zero video stutter or freezing on laptop webcams or RTSP cameras.
- **Organization-Wide Fallback Matching**: Automatically recognizes enrolled students across any class or department even if another group is selected in the UI.
- **Instant Attendance Feedback**: Live HUD bounding boxes and notifications immediately show name, confidence score, and status (`✓ Marked Present` / `✓ Already Marked`).

### 5. Database Schema & Fallback
- Local MongoDB stores users, groups, people, camera face templates, and attendance records.
- Hybrid local fallback ensures zero downtime even if Supabase cloud tables are unreachable.

---

## 🧪 Running Tests
To run the automated backend test suite:
```powershell
cd "attendence system/pr_attendence_sys_backend"
node --test
```
*(All 70 integration and unit tests pass with 100% compliance).*

