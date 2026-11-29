// v1 API (works with firebase-functions v4, v5 and v6+)
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
admin.initializeApp();

const db = admin.firestore();
const MAX_ATTEMPTS = 3;

// Throws unless the caller is a signed-in member whose Firestore doc has the 'admin' role.
async function requireAdmin(context) {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  }
  const snap = await db.collection('members').doc(context.auth.uid).get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('permission-denied', 'Not a member.');
  }
  const data = snap.data();
  const roles = Array.isArray(data.roles) ? data.roles : (data.role ? [data.role] : []);
  if (!roles.includes('admin')) {
    throw new functions.https.HttpsError('permission-denied', 'Admin only.');
  }
}

// ---- Admin: set (or reset) any member's password at any time, without needing their old one ----
exports.adminSetPassword = functions.https.onCall(async (data, context) => {
  await requireAdmin(context);
  const { uid, newPassword } = data || {};
  if (!uid || !newPassword || String(newPassword).length < 6) {
    throw new functions.https.HttpsError('invalid-argument', 'uid and a password of at least 6 characters are required.');
  }
  await admin.auth().updateUser(uid, { password: newPassword });
  await db.collection('members').doc(uid).set({ failedAttempts: 0, locked: false }, { merge: true });
  return { success: true };
});

// ---- Admin: unlock a locked member (and optionally set a fresh password in the same step) ----
exports.adminUnlockMember = functions.https.onCall(async (data, context) => {
  await requireAdmin(context);
  const { uid, newPassword } = data || {};
  if (!uid) throw new functions.https.HttpsError('invalid-argument', 'uid is required.');
  if (newPassword && String(newPassword).length < 6) {
    throw new functions.https.HttpsError('invalid-argument', 'Password must be at least 6 characters.');
  }
  const updatePayload = { disabled: false };
  if (newPassword) updatePayload.password = newPassword;
  await admin.auth().updateUser(uid, updatePayload);
  await db.collection('members').doc(uid).set({ failedAttempts: 0, locked: false }, { merge: true });
  return { success: true };
});

// ---- Called by the client after a failed login (wrong password). Locks the account
// (disables Firebase Auth sign-in entirely) after 3 consecutive failures. ----
exports.recordFailedLogin = functions.https.onCall(async (data) => {
  const { mobile } = data || {};
  if (!mobile || !/^\d{10}$/.test(mobile)) {
    throw new functions.https.HttpsError('invalid-argument', 'Valid 10-digit mobile number required.');
  }
  const email = `${mobile}@msskadle.app`;
  let userRecord;
  try {
    userRecord = await admin.auth().getUserByEmail(email);
  } catch (e) {
    // Unknown mobile number — don't reveal whether an account exists for it
    return { locked: false, attemptsRemaining: MAX_ATTEMPTS };
  }

  const memberRef = db.collection('members').doc(userRecord.uid);
  const memberSnap = await memberRef.get();
  const current = memberSnap.exists ? (memberSnap.data().failedAttempts || 0) : 0;
  const attempts = current + 1;

  if (attempts >= MAX_ATTEMPTS) {
    await admin.auth().updateUser(userRecord.uid, { disabled: true });
    await memberRef.set({ failedAttempts: attempts, locked: true }, { merge: true });
    return { locked: true, attemptsRemaining: 0 };
  }

  await memberRef.set({ failedAttempts: attempts }, { merge: true });
  return { locked: false, attemptsRemaining: MAX_ATTEMPTS - attempts };
});

// ---- Called by the client right after a successful login, to clear the counter ----
exports.resetFailedLogin = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  await db.collection('members').doc(context.auth.uid).set({ failedAttempts: 0 }, { merge: true });
  return { success: true };
});

// ---- PUBLIC (read-only) data for the website: gallery photos, events and committee ----
// The website calls this URL. It returns ONLY these three lists — never member,
// payment or login data. Runs with admin rights, so no Firestore rules change is needed.
const MAX_PHOTOS = 60; // newest photos only, keeps the response small
exports.publicSiteData = functions.https.onRequest(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET');
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'GET') return res.status(405).send('GET only');
  try {
    const [g, e, c] = await Promise.all([
      db.collection('gallery').orderBy('createdAt', 'desc').limit(MAX_PHOTOS).get(),
      db.collection('countdownEvents').orderBy('order', 'asc').get(),
      db.collection('committee').orderBy('order', 'asc').get(),
    ]);
    const gallery = g.docs.map(d => {
      const p = d.data();
      return { url: p.url || '', captionKn: p.captionKn || '', captionEn: p.captionEn || '', year: String(p.year || '2025') };
    }).filter(p => p.url);
    const events = e.docs.map(d => {
      const x = d.data();
      return { nameEn: x.nameEn || '', nameKn: x.nameKn || '', date: x.date || '', expiry: x.expiry || '', order: x.order || 99 };
    });
    const committee = c.docs.map(d => {
      const x = d.data();
      return { roleKn: x.roleKn || '', name: x.name || '', order: x.order || 99 };
    });
    res.set('Cache-Control', 'public, max-age=120');
    return res.json({ gallery, events, committee });
  } catch (err) {
    console.error('publicSiteData failed', err);
    return res.status(500).json({ error: 'failed' });
  }
});


// =====================================================================
// OTP LOGIN SUPPORT
// Members log in by SMS OTP with their mobile number. For OTP to open the
// member's EXISTING account (same data, payments, roles), that account must
// carry their phone number. These functions keep it in sync.
// =====================================================================

// Puts +91<mobile> on the member's login. Returns 'ok' | 'conflict' | 'skipped'.
async function setPhone(uid, mobile) {
  mobile = String(mobile || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(mobile)) return 'skipped';
  const phone = '+91' + mobile;
  let user;
  try { user = await admin.auth().getUser(uid); } catch (e) { return 'skipped'; } // e.g. name-only member, no login yet
  if (user.phoneNumber === phone) return 'ok';
  try {
    const other = await admin.auth().getUserByPhoneNumber(phone);
    if (other.uid !== uid) {
      const otherDoc = await db.collection('members').doc(other.uid).get();
      if (otherDoc.exists) {
        console.warn(`Mobile ${mobile} is used by two members: ${other.uid} and ${uid}`);
        return 'conflict';
      }
      // stray/abandoned login holding this number (e.g. old login after a mobile change) → free it
      await admin.auth().updateUser(other.uid, { phoneNumber: null });
    }
  } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
  }
  await admin.auth().updateUser(uid, { phoneNumber: phone });
  return 'ok';
}

// Runs automatically whenever a member is added or their mobile number changes.
exports.onMemberMobileChange = functions.firestore.document('members/{uid}').onWrite(async (change, context) => {
  if (!change.after.exists) return null;
  const after = change.after.data();
  const before = change.before.exists ? change.before.data() : null;
  if (before && before.mobile === after.mobile) return null; // e.g. lastLogin update — nothing to do
  try { await setPhone(context.params.uid, after.mobile); } catch (e) { console.error('onMemberMobileChange', e); }
  return null;
});

// Called by the app after a member logs in with their password.
exports.linkMyPhone = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const snap = await db.collection('members').doc(context.auth.uid).get();
  if (!snap.exists) return { status: 'no-member' };
  return { status: await setPhone(context.auth.uid, snap.data().mobile) };
});

// Admin-only: link ALL members' numbers at once (the app runs this when an admin logs in).
exports.syncMemberPhones = functions.runWith({ timeoutSeconds: 300 }).https.onCall(async (data, context) => {
  await requireAdmin(context);
  const snap = await db.collection('members').get();
  const result = { ok: 0, conflict: 0, skipped: 0 };
  for (const d of snap.docs) {
    try { result[await setPhone(d.id, d.data().mobile)]++; }
    catch (e) { console.error('sync', d.id, e.message); result.skipped++; }
  }
  return result;
});

// ---- Secret voting code: a NEW code every time a member logs in ----
// Keeps voterCodes/{uid} and voterRegistry/{mobile}_{code} in step, so the old code stops working at once.
function randomCode() { return String(100000 + require('crypto').randomInt(0, 900000)); }
exports.rotateMyVoterCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const uid = context.auth.uid;
  const mSnap = await db.collection('members').doc(uid).get();
  if (!mSnap.exists || mSnap.data().status !== 'approved') return { status: 'not-approved' };
  const mob = String(mSnap.data().mobile || '').replace(/\D/g, '').slice(-10);
  const codeRef = db.collection('voterCodes').doc(uid);
  const old = await codeRef.get();
  const oldCode = old.exists ? String(old.data().code || '') : '';
  const code = randomCode();
  const batch = db.batch();
  batch.set(codeRef, { code, updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: 'auto-login' });
  if (mob.length === 10) {
    if (oldCode) batch.delete(db.collection('voterRegistry').doc(`${mob}_${oldCode}`));
    batch.set(db.collection('voterRegistry').doc(`${mob}_${code}`), { memberId: uid });
  }
  await batch.commit();
  return { status: 'ok', code };
});

// ---- Birthdays: every morning 7:00 IST, post a greeting to the app's Announcements (free, automatic) ----
// WhatsApp/SMS to all members from the app is one tap for Admin/Secretary/Treasurer (see Home birthday card).
// Fully automatic WhatsApp/SMS needs a paid provider (WhatsApp Business API / DLT-registered SMS gateway).
exports.birthdayGreetings = functions.pubsub.schedule('0 7 * * *').timeZone('Asia/Kolkata').onRun(async () => {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const ymd = `${now.getFullYear()}-${mm}-${dd}`;
  const snap = await db.collection('members').where('status', '==', 'approved').get();
  const people = snap.docs.map(d => d.data()).filter(m => {
    const p = String(m.dob || '').split('-'); return p.length === 3 && p[1] === mm && p[2] === dd;
  });
  if (!people.length) return null;
  const ref = db.collection('announcements').doc(`bday_${ymd}`); // one per day, never duplicated
  if ((await ref.get()).exists) return null;
  const names = people.map(m => m.nameKn || m.name).join(', ');
  await ref.set({
    titleKn: '🎂 ಹುಟ್ಟುಹಬ್ಬದ ಶುಭಾಶಯಗಳು', titleEn: 'Happy Birthday',
    body: `ಇಂದು ${names} ಅವರ ಹುಟ್ಟುಹಬ್ಬ. ಶ್ರೀ ಮಹಾಗಣಪತಿ ದೇವರು ಆಯುರಾರೋಗ್ಯ, ಸುಖ-ಶಾಂತಿ ನೀಡಲಿ. 🙏\nToday is the birthday of ${people.map(m => m.name).join(', ')}. Happy Birthday! 🎉`,
    image: null, validUntil: ymd, auto: 'birthday',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  return null;
});

// ---- Announcements by Secretary (only when Admin has switched the permission on) ----
exports.publishAnnouncement = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const uid = context.auth.uid;
  const mSnap = await db.collection('members').doc(uid).get();
  if (!mSnap.exists || mSnap.data().status !== 'approved') throw new functions.https.HttpsError('permission-denied', 'Not an approved member.');
  const m = mSnap.data();
  const roles = Array.isArray(m.roles) && m.roles.length ? m.roles : [m.role || 'member'];
  const isAdmin = roles.includes('admin');
  const settings = (await db.collection('settings').doc('association').get()).data() || {};
  const allowed = isAdmin || (roles.includes('secretary') && settings.secretaryCanAnnounce === true);
  if (!allowed) throw new functions.https.HttpsError('permission-denied', 'Admin has not given publish permission.');
  const str = (v, max) => String(v == null ? '' : v).slice(0, max);

  if (data && data.action === 'delete') {
    const ref = db.collection('announcements').doc(str(data.id, 200));
    const a = await ref.get();
    if (!a.exists) return { status: 'gone' };
    if (!isAdmin && a.data().postedByUid !== uid) throw new functions.https.HttpsError('permission-denied', 'You can delete only your own announcements.');
    await ref.delete();
    return { status: 'deleted' };
  }

  const titleKn = str(data && data.titleKn, 200).trim(), titleEn = str(data && data.titleEn, 200).trim();
  if (!titleKn || !titleEn) throw new functions.https.HttpsError('invalid-argument', 'Titles are required.');
  const image = data.image && String(data.image).startsWith('data:image/') ? String(data.image).slice(0, 900000) : null;
  const validUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(data.validUntil || '')) ? data.validUntil : null;
  const ref = await db.collection('announcements').add({
    titleKn, titleEn, body: str(data.body, 4000), image, validUntil,
    postedByUid: uid, postedByName: m.name || '', postedByRole: isAdmin ? 'admin' : 'secretary',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  return { status: 'ok', id: ref.id };
});

// ---- Activity tracker: app sends short descriptions; who/when is added here so it can't be faked ----
exports.logActivity = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const items = Array.isArray(data && data.items) ? data.items.slice(0, 100) : [];
  if (!items.length) return { saved: 0 };
  const uid = context.auth.uid;
  const mSnap = await db.collection('members').doc(uid).get();
  const m = mSnap.exists ? mSnap.data() : {};
  const roles = Array.isArray(m.roles) && m.roles.length ? m.roles : [m.role || 'member'];
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const batch = db.batch();
  items.forEach(it => {
    batch.set(db.collection('activityLog').doc(), {
      at: admin.firestore.FieldValue.serverTimestamp(),
      clientAt: str(it.clientAt, 40),
      byUid: uid, byName: str(m.name || context.auth.token.phone_number || uid, 120), byRoles: roles.join(', '),
      op: str(it.op, 20), path: str(it.path, 200), summary: str(it.summary, 1000)
    });
  });
  await batch.commit();
  return { saved: items.length };
});

// Admin only: read the activity log for a date range (IST dates, inclusive)
exports.getActivityLog = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be signed in.');
  const mSnap = await db.collection('members').doc(context.auth.uid).get();
  const m = mSnap.exists ? mSnap.data() : {};
  const roles = Array.isArray(m.roles) && m.roles.length ? m.roles : [m.role || 'member'];
  if (!roles.includes('admin')) throw new functions.https.HttpsError('permission-denied', 'Admin only.');
  const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (!ok(data && data.from) || !ok(data && data.to)) throw new functions.https.HttpsError('invalid-argument', 'Dates required.');
  const from = new Date(`${data.from}T00:00:00+05:30`);
  const to = new Date(new Date(`${data.to}T00:00:00+05:30`).getTime() + 24 * 3600 * 1000);
  const snap = await db.collection('activityLog')
    .where('at', '>=', admin.firestore.Timestamp.fromDate(from))
    .where('at', '<', admin.firestore.Timestamp.fromDate(to))
    .orderBy('at', 'desc').limit(20000).get();
  const items = snap.docs.map(d => {
    const a = d.data();
    return { at: a.at ? a.at.toDate().toISOString() : a.clientAt, byName: a.byName, byRoles: a.byRoles, op: a.op, path: a.path, summary: a.summary };
  });
  return { items };
});
