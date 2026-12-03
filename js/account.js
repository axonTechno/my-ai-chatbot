/* =========================================================
   AXON AI — account.js
   Account screen: avatar, name, email, sync status, logout.
   ========================================================= */

import { store, persistProfile, persistSettings } from "./state.js";
import { $, $$, toast, confirmDialog } from "./ui.js";
import { refreshAccountChip, renderHistory } from "./sidebar.js";
import { isSignedIn, backendConfigured, queueOutbox, pushProfile, session } from "./backend.js";
import { signOut, openAuthPage, restoreFromCloud, syncNow } from "./auth.js";
import { renderMessages } from "./chat.js";

function paintSync() {
  const badge = $("#syncBadge");
  const detail = $("#syncDetail");
  const note = $("#syncNote");
  const btn = $("#syncNowBtn");
  const signedIn = isSignedIn();

  if (badge) {
    badge.className = `sync-badge ${signedIn ? "cloud" : "local"}`;
    const use = badge.querySelector("use");
    if (use) use.setAttribute("href", signedIn ? "#i-cloud" : "#i-smartphone");
    const label = badge.querySelector("span");
    if (label) label.textContent = signedIn ? "Cloud" : "Local";
  }
  if (detail) {
    if (!signedIn) detail.textContent = "No account connected";
    else if (!backendConfigured()) detail.textContent = "Account service not connected";
    else if (store.meta.lastSync) detail.textContent = `Last sync ${new Date(store.meta.lastSync).toLocaleString()}`;
    else detail.textContent = "Not synced yet";
  }
  if (note) {
    note.textContent = !backendConfigured()
      ? "Account sync is not connected on this build. Chats stay on this device and are never uploaded."
      : signedIn
        ? "Your conversations are saved to this account and restored on any device you sign in from."
        : "Sign in to save your conversations to your account.";
  }
  if (btn) btn.disabled = !signedIn;
}

function paint({ preserveAvatarDraft = false } = {}) {
  const img = $("#accountAvatarImg");
  if (img) {
    const nameText = (store.profile.name || "").trim();
    img.textContent = store.profile.photo ? "" : (Array.from(nameText)[0] || "G").toLocaleUpperCase();
    img.style.backgroundImage = store.profile.photo ? `url("${store.profile.photo}")` : "";
    img.classList.toggle("has-photo", Boolean(store.profile.photo));
    img.setAttribute("aria-label", store.profile.photo ? "Profile photo" : `${nameText || "Guest"} profile initial`);
  }
  $("#removeProfilePhotoBtn")?.classList.toggle("hidden", !store.profile.photo);
  const nameEl = $("#accountName");
  if (nameEl) nameEl.textContent = store.profile.name || "Guest";
  const emailEl = $("#accountEmail");
  if (emailEl) {
    emailEl.textContent = store.profile.email || (isSignedIn() ? store.session.email : "Not signed in");
  }

  const nameInput = $("#profileNameInput");
  if (nameInput) nameInput.value = store.profile.name || "";
  const bioInput = $("#profileBioInput");
  if (bioInput) bioInput.value = store.profile.bio || "";
  const currentEmail = $("#currentAccountEmail");
  if (currentEmail) currentEmail.textContent = isSignedIn() ? session().email : "Not signed in";

  const note = $("#accountEmailNote");
  if (note) {
    note.textContent = backendConfigured()
      ? isSignedIn()
        ? "Signed in. Your chats sync to this account."
        : "Sign in to sync your chats across devices."
      : "Account sync is not connected on this build. Chats stay on this device.";
  }

  const signInBtn = $("#accountSignInBtn");
  if (signInBtn) {
    signInBtn.textContent = isSignedIn() ? "Switch account" : "Sign in with email";
  }

  const sessionNote = $("#sessionNote");
  if (sessionNote) {
    sessionNote.textContent = isSignedIn()
      ? `Signed in as ${session().email}`
      : "You are using AXON locally on this device.";
  }

  paintSync();
}

function showAccountPage(pageId) {
  document.querySelectorAll(".full-page").forEach((page) => page.classList.add("hidden"));
  const page = document.getElementById(pageId);
  if (!page) return;
  page.classList.remove("hidden");
  page.scrollTop = 0;
  const content = page.querySelector(".page-content");
  if (content) content.scrollTop = 0;
}

export function openAccountPage() {
  paint();
  showAccountPage("accountPage");
}

export function closeAccountPage() {
  $("#accountPage")?.classList.add("hidden");
}

export function openAccountAccessPage() {
  paint();
  showAccountPage("accountAccessPage");
}

async function saveProfile() {
  const nameInput = $("#profileNameInput");
  const name = (nameInput?.value || "").trim().slice(0, 60);
  store.profile.name = name;
  store.profile.bio = ($("#profileBioInput")?.value || "").trim().slice(0, 240);
  persistProfile();
  refreshAccountChip();
  renderMessages();
  document.dispatchEvent(new CustomEvent("axon:profile-changed"));

  if (isSignedIn()) {
    try {
      const profileForSync = { name: store.profile.name, avatar: store.profile.avatar, email: store.profile.email, bio: store.profile.bio };
      await pushProfile(profileForSync);
      toast("Saved and synced", "ok");
    } catch (e) {
      queueOutbox({ kind: "profile" });
      toast("Saved on this device — will sync later");
    }
  } else {
    toast("Saved", "ok");
  }
  paint();
}

async function doLogout() {
  const ok = await confirmDialog({
    title: "Are you sure you want to log out?",
    text: "Your conversations stay saved on this device and are restored when you sign in again.",
    okLabel: "Log out"
  });
  if (!ok) return;

  // Do not wait for a network outbox flush here: it made logout feel slow.
  // Local sign-out is immediate; pending items remain available for a later sync.
  signOut();
  closeAccountPage();
  $("#accountAccessPage")?.classList.add("hidden");
  openAuthPage();
  toast("Logged out");
}

export function initAccount() {
  $("#editProfilePhotoBtn")?.addEventListener("click", () => $("#profilePhotoInput")?.click());
  $("#removeProfilePhotoBtn")?.addEventListener("click", () => {
    store.profile.photo = "";
    persistProfile();
    refreshAccountChip();
    renderMessages();
    document.dispatchEvent(new CustomEvent("axon:profile-changed"));
    paint();
    toast("Profile photo removed");
  });
  $("#profilePhotoInput")?.addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast("Choose an image file.", "error"); return; }
    if (file.size > 10 * 1024 * 1024) { toast("Choose an image smaller than 10 MB.", "error"); return; }
    try {
      const source = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("Could not read this image."));
        reader.readAsDataURL(file);
      });
      const compressed = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => {
          const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          const context = canvas.getContext("2d");
          if (!context) { reject(new Error("Image editing is not supported.")); return; }
          context.fillStyle = "#ffffff";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        };
        image.onerror = () => reject(new Error("Could not open this image."));
        image.src = source;
      });
      store.profile.photo = compressed;
      persistProfile();
      refreshAccountChip();
      renderMessages();
      document.dispatchEvent(new CustomEvent("axon:profile-changed"));
      paint();
      toast("Profile photo updated");
    } catch (error) {
      toast(error.message || "Could not update profile photo.", "error");
    }
  });

  $("#saveProfileBtn")?.addEventListener("click", saveProfile);
  $("#cancelProfileBtn")?.addEventListener("click", closeAccountPage);
  $("#logoutBtn")?.addEventListener("click", doLogout);
  $("#syncNowBtn")?.addEventListener("click", async () => {
    const btn = $("#syncNowBtn");
    if (btn) btn.disabled = true;
    await syncNow();
    paint();
    if (btn) btn.disabled = !isSignedIn();
  });
  $("#switchAccountBtn")?.addEventListener("click", () => {
    $("#accountAccessPage")?.classList.add("hidden");
    openAuthPage();
  });
  $("#accountLogoutBtn")?.addEventListener("click", doLogout);

  $("#sidebarAccount")?.addEventListener("click", openAccountPage);
  $("#accountBtn")?.addEventListener("click", openAccountAccessPage);
  $("#settingsAccountBtn")?.addEventListener("click", () => {
    openAccountAccessPage();
  });

  const backButton = $("#accountPage button[data-back]");
  if (backButton) backButton.addEventListener("click", closeAccountPage);
  const accountBackButton = $("#accountAccessPage button[data-back]");
  if (accountBackButton) accountBackButton.addEventListener("click", () => $("#accountAccessPage")?.classList.add("hidden"));

  document.addEventListener("axon:open-account", openAccountPage);
  document.addEventListener("axon:sync-changed", () => {
    if (!$("#accountPage")?.classList.contains("hidden")) paint();
  });
  document.addEventListener("axon:auth-changed", () => {
    paint();
    if (isSignedIn()) restoreFromCloud().then((r) => {
      if (!r.error && r.merged) toast(`${r.merged} conversation(s) restored`, "ok");
    });
  });
  document.addEventListener("axon:profile-changed", () => {
    refreshAccountChip();
  });
  document.addEventListener("axon:settings-changed", () => {
    if (!$("#accountPage")?.classList.contains("hidden")) paint();
  });

  paint();
}

export { paint as paintAccount };
