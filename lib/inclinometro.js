'use strict';

// Phone inclinometer — sensor acquisition and angle geometry only, no UI and no app state.
// Source of truth for the ecosystem: physiq-motion uses it, and Escaleras copies it at
// build time from the hub (physiq/motion/lib/inclinometro.js). Classic script that
// defines the global `Inclinometro`.
//
// Sensor:
//   Inclinometro.supported()            → bool (DeviceOrientationEvent present)
//   Inclinometro.needsPermission()      → bool (iOS 13+: must ask from a user gesture)
//   await Inclinometro.requestPermission() → true if granted (or if asking threw: then try anyway)
//   Inclinometro.start({ onOrientation(e), onMotion(e, gTotal) })   — idempotent
//   Inclinometro.sensor  { alpha, beta, gamma }   — live object; beta/gamma derived from gravity
//   Inclinometro.grav    { x, y, z }              — live object; accelerationIncludingGravity (m/s²)
//   Inclinometro.gTotal()                         → |grav|
//   Inclinometro.motionSeen()                     → bool (false = devicemotion never fired,
//                                                    grav is then derived from Euler angles)
//
// Geometry (all in degrees; the grav-based ones read the live `grav`):
//   foldAngle(deg), angularDiff(a, b)
//   normalizedGrav()                    → {x,y,z} unit vector, or null if |grav| ≤ 0.1
//   angleFromRef(ref)                   → angle between gravity now and a unit reference vector
//   segmentInclination()                → phone flat, screen up: tilt vs horizontal (±180)
//   verticalInclination()               → phone on edge, landscape: tilt vs vertical (0–90)
//   signedVerticalInclination()         → same, signed (+ flexion / − extension)
//   complementaryStep(prev, accelDeg, gTotal, rateDegPerS, dt)
//                                       → gyro + accelerometer fusion, trusting the
//                                         accelerometer less when |g| is far from 9.81

const Inclinometro = (() => {
  const sensor = { alpha: 0, beta: 0, gamma: 0 };
  const grav   = { x: 0, y: 0, z: 0 };
  let _started = false, _motionSeen = false, _cb = {};

  const gTotal = () => Math.sqrt(grav.x ** 2 + grav.y ** 2 + grav.z ** 2);

  function _deriveBetaGamma() {
    sensor.beta  = Math.atan2(grav.z, -grav.y) * 180 / Math.PI;
    sensor.gamma = Math.atan2(grav.x, -grav.y) * 180 / Math.PI;
  }

  function _onOrientation(e) {
    if (e.alpha === null) return;
    sensor.alpha = e.alpha;
    // Emulator fallback: derive the gravity vector from Euler angles when devicemotion never fires
    if (!_motionSeen && e.beta !== null && e.gamma !== null) {
      const bRad = e.beta  * Math.PI / 180;
      const gRad = e.gamma * Math.PI / 180;
      const g    = 9.81;
      grav.x = g * Math.cos(bRad) * Math.sin(gRad);
      grav.y = -g * Math.sin(bRad);
      grav.z = -g * Math.cos(bRad) * Math.cos(gRad);
      _deriveBetaGamma();
    }
    _cb.onOrientation?.(e);
  }

  function _onMotion(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x === null) return;
    _motionSeen = true;
    grav.x = g.x; grav.y = g.y; grav.z = g.z;
    const gt = gTotal();
    if (gt > 0.5) _deriveBetaGamma();
    _cb.onMotion?.(e, gt);
  }

  function needsPermission() {
    return typeof window.DeviceOrientationEvent?.requestPermission === 'function' ||
           typeof window.DeviceMotionEvent?.requestPermission     === 'function';
  }

  async function requestPermission() {
    try {
      const requests = [];
      if (typeof window.DeviceOrientationEvent?.requestPermission === 'function')
        requests.push(DeviceOrientationEvent.requestPermission());
      if (typeof window.DeviceMotionEvent?.requestPermission === 'function')
        requests.push(DeviceMotionEvent.requestPermission());
      const results = await Promise.all(requests);
      return !results.some(r => r !== 'granted');
    } catch {
      return true;
    }
  }

  function start(callbacks = {}) {
    _cb = callbacks;
    if (_started) return;
    _started = true;
    window.addEventListener('deviceorientation', _onOrientation, true);
    window.addEventListener('devicemotion',      _onMotion,      true);
  }

  // ── Geometry ──
  function foldAngle(deg) {
    const a = Math.abs(deg) % 360;
    return a > 180 ? 360 - a : a;
  }

  // Angular difference with wrap-around (alpha: 0–360°, beta: ±180°)
  function angularDiff(a, b) {
    let d = a - b;
    while (d >  180) d -= 360;
    while (d < -180) d += 360;
    return d;
  }

  function normalizedGrav() {
    const m = gTotal();
    return m > 0.1 ? { x: grav.x / m, y: grav.y / m, z: grav.z / m } : null;
  }

  function angleFromRef(ref) {
    const gn = normalizedGrav();
    if (!gn || !ref) return 0;
    const dot = Math.max(-1, Math.min(1, gn.x * ref.x + gn.y * ref.y + gn.z * ref.z));
    return Math.acos(dot) * 180 / Math.PI;
  }

  // Segment tilt vs absolute horizontal (phone flat, screen up). atan2(grav.y, grav.z):
  // positive when the top edge lifts, negative when the bottom one does. ±180°; jumps at ±180° (screen down).
  function segmentInclination() {
    if (gTotal() < 0.5) return 0;
    return Math.atan2(grav.y, grav.z) * 180 / Math.PI;
  }

  // Segment tilt vs absolute vertical (phone on edge, landscape, screen sagittal).
  // acos(|grav.x| / |g|): 0° when the phone's short axis is vertical, grows as it tilts.
  function verticalInclination() {
    const gt = gTotal();
    if (gt < 0.5) return 0;
    return Math.acos(Math.min(1, Math.abs(grav.x) / gt)) * 180 / Math.PI;
  }

  // Magnitude from grav.x (0° vertical in landscape); sign from -grav.y (+ flexion, − extension).
  function signedVerticalInclination() {
    const gt = gTotal();
    if (gt < 0.5) return 0;
    return Math.acos(Math.min(1, Math.abs(grav.x) / gt)) * 180 / Math.PI * -Math.sign(grav.y);
  }

  function complementaryStep(prev, accelDeg, gt, rateDegPerS, dt) {
    const confidence = 1 - Math.min(1, Math.abs(gt - 9.81) / 5);
    return confidence * accelDeg + (1 - confidence) * (prev + (rateDegPerS || 0) * dt);
  }

  return Object.freeze({
    sensor, grav,
    supported: () => !!window.DeviceOrientationEvent,
    needsPermission, requestPermission, start,
    gTotal, motionSeen: () => _motionSeen,
    foldAngle, angularDiff, normalizedGrav, angleFromRef,
    segmentInclination, verticalInclination, signedVerticalInclination,
    complementaryStep,
  });
})();
