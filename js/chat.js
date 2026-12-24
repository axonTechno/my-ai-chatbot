/* =========================================================
   AXON AI — chat.js
   Chat rendering + conversation engine.
   • Incremental streaming (only the live node is touched)
   • Edit → regenerate from that point (old branch removed)
   • Regenerate / stop / retry with real error reporting
   ========================================================= */

import { store, uid, getChat, createChat, touchChat, persistChats, scheduleSaveChats, flushSaveChats } from "./state.js";
import { saveImage, getImageBlob, getImageURL, deleteImage } from "./image-store.js";
import { saveVideo, getVideoBlob } from "./video-store.js";
import { sendChat, generateImage, editImage, AIError, buildHistory } from "./ai.js";
import { modelInfo } from "./config.js";
import { renderMarkdown, setMarkdown } from "./markdown.js";
import { $, toast, copyText, confirmDialog, openImageViewer, closeImageViewer, formatTime, haptic, downloadFile } from "./ui.js";
import { queueOutbox, isSignedIn } from "./backend.js";
import { shareMessageSheet, shareChatSheet } from "./share.js";

const state = {
  activeChatId: null,
  streaming: false,
  controller: null,
  editingId: null,
  pendingImages: [],
  pendingVideo: null,
  liveNode: null,
  liveText: "",
  rafPending: false,
  autoScroll: true,
  lastSent: null
};

async function resolveImageData(image) {
  if (!image) return "";
  if (typeof image === "string") return image;
  if (image.dataUrl) return image.dataUrl;
  if (!image.imageId) return "";
  const blob = await getImageBlob(image.imageId);
  if (!blob) throw new Error("Saved image could not be loaded.");
  return await new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read saved image."));
    reader.readAsDataURL(blob);
  });
}

async function readBlobAsDataURL(blob) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read the video file."));
    reader.readAsDataURL(blob);
  });
}

/* Sample a video into compact chronological frames for vision models. */
async function sampleVideoFrames(file, maxFrames = 12) {
  if (!(file instanceof Blob)) throw new Error("Saved video file is unavailable.");
  const objectUrl = URL.createObjectURL(file);
  const player = document.createElement("video");
  player.muted = true;
  player.playsInline = true;
  player.preload = "auto";

  try {
    // Register listeners before assigning src: on Android, metadata can arrive very quickly.
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Video could not be decoded for analysis.")), 20000);
      player.addEventListener("loadeddata", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      player.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("This MP4 could not be decoded by the browser. Try another MP4 export."));
      }, { once: true });
    });
    player.src = objectUrl;
    player.load();
    await loaded;

    const duration = Number(player.duration);
    const width = player.videoWidth;
    const height = player.videoHeight;
    if (!Number.isFinite(duration) || duration <= 0 || !width || !height) {
      throw new Error("The browser could not read this video's frames.");
    }

    const count = Math.min(maxFrames, Math.max(1, Math.ceil(duration / 2)));
    const scale = Math.min(1, 640 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Video frame extraction is unavailable in this browser.");

    const frames = [];
    for (let i = 0; i < count; i++) {
      // Seek every frame, including the first, so a decoded frame is available before drawing.
      const time = Math.min(Math.max(0.05, duration * i / count), Math.max(0, duration - 0.05));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Video frame extraction timed out.")), 10000);
        player.addEventListener("seeked", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        player.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("Could not decode a video frame."));
        }, { once: true });
        player.currentTime = time;
      });

      // Wait until the browser has actually presented the decoded frame.
      if (typeof player.requestVideoFrameCallback === "function") {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 700);
          player.requestVideoFrameCallback(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      } else {
        await new Promise(resolve => setTimeout(resolve, 120));
      }

      context.drawImage(player, 0, 0, canvas.width, canvas.height);
      frames.push(canvas.toDataURL("image/jpeg", 0.72));
    }

    return frames;
  } finally {
    player.pause();
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(objectUrl);
  }
}

async function resolveVideoData(video) {
  if (!video) return "";
  if (video.dataUrl) return video.dataUrl;
  const blob = await getVideoBlob(video.videoId);
  if (!blob) throw new Error("Saved video could not be loaded from this device.");
  return await readBlobAsDataURL(blob);
}

async function resolveMessageImages(messages) {
  const history = buildHistory(messages);
  const eligible = messages.filter(m => ((m.content && m.content.trim()) || (m.images && m.images.length)) && !m.error);
  for (let i=0; i<history.length; i++) {
    if (eligible[i]?.images?.length) history[i].images = (await Promise.all(eligible[i].images.map(resolveImageData))).filter(Boolean);
  }
  return history;
}
export function getState() {
  return state;
}

export function activeChat() {
  return getChat(state.activeChatId);
}

/* ================= SCROLL ================= */

function scroller() {
  return $("#chatArea");
}

function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

export function scrollToBottom(smooth = true) {
  const el = scroller();
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  state.autoScroll = true;
  $("#scrollBottomBtn")?.classList.add("hidden");
}

function maybeAutoScroll() {
  if (!state.autoScroll) return;
  const el = scroller();
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

/* ================= RENDER ================= */

const AVATARS = {
  male: "./assets/male-avatar.webp",
  female: "./assets/female-avatar.webp"
};

export function avatarSrc(kind) {
  return AVATARS[kind] || AVATARS.male;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function icon(id, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
}

function buildHead(message) {
  return el("div", "msg-head");
}

function buildImages(message) {
  if (!message.images || !message.images.length) return null;

  const wrap = el("div", "msg-images");

  message.images.forEach((img) => {
    if (!img || (!img.dataUrl && !img.imageId)) return;

    const thumb = el("img");
    thumb.alt = "Attached image";
    thumb.loading = "lazy";

    const showImage = (src) => {
      if (!src) return;
      thumb.src = src;
      thumb.addEventListener("click", () => {
        openImageViewer(src, "Attached image");
      });
    };

    if (img.dataUrl) {
      showImage(img.dataUrl);
    } else {
      getImageURL(img.imageId).then(showImage).catch((error) => {
        console.warn("[axon] Attached image load failed", error);
      });
    }

    wrap.appendChild(thumb);
  });

  return wrap.children.length ? wrap : null;
}
function buildVideoAttachment(video) {
  if (!video) return null;
  const wrap = el("div", "msg-video");
  if (video.thumbnail) {
    const thumb = el("img", "msg-video-thumb");
    thumb.src = video.thumbnail;
    thumb.alt = "Video thumbnail";
    wrap.appendChild(thumb);
  } else {
    wrap.appendChild(el("div", "msg-video-placeholder", "MP4"));
  }
  const details = el("div", "msg-video-details");
  details.appendChild(el("strong", null, video.name || "video.mp4"));
  const size = Number(video.size) ? ` · ${(Number(video.size) / (1024 * 1024)).toFixed(1)} MB` : "";
  details.appendChild(el("span", null, `MP4 video${size}`));
  wrap.appendChild(details);
  return wrap;
}

function actionButton({ iconId, label, onClick, active = false, danger = false, text = "" }) {
  const btn = el("button");
  btn.type = "button";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  if (active) btn.classList.add("active");
  if (danger) btn.classList.add("danger");
  btn.appendChild(icon(iconId));
  if (text) btn.appendChild(el("span", null, text));
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick(btn);
  });
  return btn;
}

function buildActions(message, chat) {
  const actions = el("div", "msg-actions");
  const isLastAi =
    message.role === "assistant" &&
    chat.messages[chat.messages.length - 1] &&
    chat.messages[chat.messages.length - 1].id === message.id;

  if (message.role === "assistant") {
    if (!message.error) {
      actions.appendChild(
        actionButton({
          iconId: "i-copy",
          label: "Copy answer",
          onClick: async () => {
            const ok = await copyText(message.content);
            toast(ok ? "Copied to clipboard" : "Could not copy", ok ? "" : "error");
          }
        })
      );
      actions.appendChild(
        actionButton({
          iconId: "i-share",
          label: "Share answer",
          onClick: () => shareMessage(message)
        })
      );
      actions.appendChild(
        actionButton({
          iconId: "i-thumbs-up",
          label: "Like answer",
          active: message.rating === "like",
          onClick: (btn) => rateMessage(chat, message, "like", btn)
        })
      );
      actions.appendChild(
        actionButton({
          iconId: "i-thumbs-down",
          label: "Dislike answer",
          active: message.rating === "dislike",
          onClick: (btn) => rateMessage(chat, message, "dislike", btn)
        })
      );
      if (isLastAi && !state.streaming) {
        actions.appendChild(
          actionButton({
            iconId: "i-refresh",
            label: "Regenerate response",
            text: "Retry",
            onClick: () => regenerate(chat, message.id)
          })
        );
      }
    }
  } else {
    const menu = el("div", "user-action-menu");
    menu.appendChild(actionButton({
      iconId: "i-copy",
      label: "Copy message",
      onClick: async () => {
        const ok = await copyText(message.content);
        toast(ok ? "Copied to clipboard" : "Could not copy", ok ? "" : "error");
      }
    }));
    menu.appendChild(actionButton({
      iconId: "i-edit",
      label: "Edit message",
      onClick: () => startEdit(chat, message.id)
    }));
    menu.appendChild(actionButton({
      iconId: "i-share",
      label: "Share message",
      onClick: () => shareMessage(message)
    }));
    actions.appendChild(menu);
  }


  return actions;
}

function buildErrorCard(chat, message) {
  const box = el("div", "msg-error");
  const title = el("div", "err-title");
  title.appendChild(icon("i-alert"));
  title.appendChild(el("span", null, message.error.title || "AXON could not answer"));
  box.appendChild(title);
  if (message.error.detail) box.appendChild(el("div", "err-detail", message.error.detail));

  const actions = el("div", "err-actions");
  const retry = el("button", "btn primary");
  retry.type = "button";
  retry.appendChild(icon("i-refresh"));
  retry.appendChild(el("span", null, "Retry"));
  retry.addEventListener("click", () => retryMessage(chat, message.id));
  actions.appendChild(retry);

  const settings = el("button", "btn ghost");
  settings.type = "button";
  settings.appendChild(icon("i-settings"));
  settings.appendChild(el("span", null, "Connection"));
  settings.addEventListener("click", () => {
    document.dispatchEvent(new CustomEvent("axon:open-settings"));
  });
  actions.appendChild(settings);
  box.appendChild(actions);
  return box;
}

function buildMessage(chat, message) {
  const wrap = el("article", `msg ${message.role}`);
  wrap.dataset.id = message.id;
  wrap.appendChild(buildHead(message));

  const body = el("div", "msg-body");

  if (message.role === "user") {
    const images = buildImages(message);
    if (images) body.appendChild(images);
    const video = buildVideoAttachment(message.video);
    if (video) body.appendChild(video);
    if (message.content) {
      const text = el("div", "user-text", message.content);
      body.appendChild(text);

      requestAnimationFrame(() => {
        const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
        const maxHeight = lineHeight * 5;

        if (text.scrollHeight <= maxHeight + 2) return;

        text.classList.add("is-collapsed");

        const toggle = el("button", "user-text-toggle", "Show more");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", "false");

        toggle.addEventListener("click", () => {
          const expanded = text.classList.toggle("is-collapsed");
          toggle.textContent = expanded ? "Show more" : "Show less";
          toggle.setAttribute("aria-expanded", String(!expanded));
        });

        body.appendChild(toggle);
      });
    }
  } else if (message.error) {
    body.appendChild(buildErrorCard(chat, message));
  } else if (message.imageGeneration) {
    const panel = el("div", "generated-image-panel");
    if (message.imageStatus === "generating") {
      panel.appendChild(thinkingNode("AXON is generating your image…"));
    } else if (message.generatedImage || message.generatedImageId) {
      const image = el("img", "generated-image");
      image.alt = message.imagePrompt || "Generated image";
      panel.appendChild(image);

      (async () => {
        try {
          const src = message.generatedImage ||
            (message.generatedImageId ? await getImageURL(message.generatedImageId) : "");
          if (src && image.isConnected) {
            image.src = src;
            image.addEventListener("click", () => openImageViewer(src, image.alt, {
              onDownload: () => downloadGeneratedImage(message),
              onShare: () => shareGeneratedImage(message),
              onRegenerate: () => regenerateImage(chat, message),
              onDelete: () => deleteGeneratedImage(chat, message)
            }));
          }
        } catch (error) {
          console.error("[axon] Could not load generated image", error);
        }
      })();

      const actions = el("div", "generated-image-actions");
      actions.appendChild(actionButton({iconId:"i-download",label:"Download image",onClick:()=>downloadGeneratedImage(message)}));
      actions.appendChild(actionButton({iconId:"i-share",label:"Share image",onClick:()=>shareGeneratedImage(message)}));
      actions.appendChild(actionButton({iconId:"i-refresh",label:"Regenerate image",onClick:()=>regenerateImage(chat,message)}));
      actions.appendChild(actionButton({iconId:"i-trash",label:"Delete image",danger:true,onClick:()=>deleteGeneratedImage(chat,message)}));
      panel.appendChild(actions);

    } else if (message.imageStatus === "deleted") {
      panel.appendChild(el("p", "generated-image-error", "Image deleted"));
    } else if (message.imageStatus === "error") {
      panel.appendChild(el("p", "generated-image-error", message.imageError || "Image generation failed."));
      panel.appendChild(actionButton({iconId:"i-refresh",label:"Try again",onClick:()=>regenerateImage(chat,message)}));
    }
    body.appendChild(panel);
  } else if (message.thinking) {
    body.appendChild(thinkingNode());
  } else {
    body.appendChild(renderMarkdown(message.content));
  }

  wrap.appendChild(body);
  
  // Add sending status as separate element below the message
  if (message.pending || message.failed) {
    const statusWrap = el("div", "send-status-wrapper");
    if (message.pending) {
      const status = el("div", "send-status");
      status.appendChild(icon("i-refresh"));
      const label =
        message.pending === "offline"
          ? "Waiting for connection…"
          : message.pending === "video"
            ? "Sending video…"
            : message.pending === "image"
              ? "Sending image…"
              : "Sending...";
      status.appendChild(el("span", null, label));
      statusWrap.appendChild(status);
    } else if (message.failed) {
      const status = el("div", "send-status failed");
      status.appendChild(icon("i-alert"));
      status.appendChild(el("span", null, "Not sent"));
      statusWrap.appendChild(status);
    }
    wrap.appendChild(statusWrap);
  }
  
  // Keep controls for every completed assistant reply visible during later generations.
  // Only the currently streaming assistant reply waits until completion for its controls.
  if (message.role !== "assistant" || !message.thinking) {
    wrap.appendChild(buildActions(message, chat));
  }
  return wrap;
}

function thinkingNode(label) {
  const box = el("div", "thinking");
  box.setAttribute("aria-label", label || "AXON is thinking");
  if (label) box.appendChild(el("span", "thinking-label", label));
  box.appendChild(el("i"));
  box.appendChild(el("i"));
  box.appendChild(el("i"));
  return box;
}

/* Update the "Thinking…" label in place (e.g. when switching models). */
function setThinkingLabel(label) {
  if (!state.liveNode) return;
  const box = state.liveNode.querySelector(".thinking");
  if (!box) return;
  let span = box.querySelector(".thinking-label");
  if (!span) {
    span = el("span", "thinking-label");
    box.insertBefore(span, box.firstChild);
  }
  span.textContent = label;
}

let userMenuEventsBound = false;
let userPressTimer = null;
let userPressTarget = null;
let userPressStart = null;
let suppressContextMenuUntil = 0;

function closeUserActionMenus() {
  document.querySelectorAll(".user-action-menu.menu-open").forEach((menu) => {
    menu.classList.remove("menu-open");
    menu.style.left = "";
    menu.style.top = "";
  });
}

function openUserActionMenu(item) {
  closeUserActionMenus();
  const menu = item.querySelector(".user-action-menu");
  const body = item.querySelector(".msg-body");
  const area = document.querySelector("#chatArea");
  if (!menu || !body || !area) return;

  menu.classList.add("menu-open");
  const bodyRect = body.getBoundingClientRect();
  const areaRect = area.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const pad = 8;

  const leftMin = Math.max(pad, areaRect.left + pad);
  const leftMax = Math.min(window.innerWidth - menuRect.width - pad, areaRect.right - menuRect.width - pad);
  const left = Math.max(leftMin, Math.min(bodyRect.right - menuRect.width, leftMax));

  const topMin = Math.max(pad, areaRect.top + pad);
  const topMax = Math.min(window.innerHeight - menuRect.height - pad, areaRect.bottom - menuRect.height - pad);
  const above = bodyRect.top - menuRect.height - 8;
  const below = bodyRect.bottom + 8;
  let top = above >= topMin ? above : below;
  if (above < topMin && below > topMax) {
    top = bodyRect.top - topMin > topMax - bodyRect.bottom ? above : below;
  }
  top = Math.max(topMin, Math.min(top, topMax));
  menu.style.left = Math.max(pad, left) + "px";
  menu.style.top = Math.max(pad, top) + "px";
}

function bindUserActionMenu(list) {
  if (userMenuEventsBound) return;
  userMenuEventsBound = true;

  list.addEventListener("pointerdown", (event) => {
    const item = event.target.closest(".msg.user");
    if (!item || event.target.closest(".user-action-menu") || event.pointerType !== "touch") return;
    clearTimeout(userPressTimer);
    userPressTarget = item;
    userPressStart = { x: event.clientX, y: event.clientY };
    userPressTimer = setTimeout(() => {
      if (userPressTarget === item) {
        openUserActionMenu(item);
        suppressContextMenuUntil = Date.now() + 900;
        userPressTarget = null;
      }
    }, 500);
  });

  list.addEventListener("pointermove", (event) => {
    if (!userPressTarget || !userPressStart) return;
    if (Math.abs(event.clientX - userPressStart.x) > 10 || Math.abs(event.clientY - userPressStart.y) > 10) {
      clearTimeout(userPressTimer);
      userPressTarget = null;
    }
  });

  ["pointerup", "pointercancel"].forEach((name) => {
    list.addEventListener(name, () => {
      clearTimeout(userPressTimer);
      userPressTarget = null;
      userPressStart = null;
    });
  });

  list.addEventListener("contextmenu", (event) => {
    const item = event.target.closest(".msg.user");
    if (!item) return;
    event.preventDefault();
    if (Date.now() < suppressContextMenuUntil) return;
    openUserActionMenu(item);
  });

  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest(".user-action-menu")) closeUserActionMenus();
  }, true);

  document.querySelector("#chatArea")?.addEventListener("scroll", closeUserActionMenus, { passive: true });
  window.addEventListener("resize", closeUserActionMenus);
}

export function renderMessages() {
  const chat = activeChat();
  const list = $("#messages");
  const welcome = $("#welcomeScreen");
  if (!list || !welcome) return;
  document.body.classList.toggle("has-messages", !!chat && chat.messages.length > 0);

  if (!chat || !chat.messages.length) {
    list.classList.add("hidden");
    welcome.classList.remove("hidden");
    list.replaceChildren();
    return;
  }

  welcome.classList.add("hidden");
  list.classList.remove("hidden");

  // Keep completed assistant action toolbars attached to their message across
  // any chat refresh while another answer is streaming. Reusing the existing
  // nodes also prevents transient UI updates from dropping feedback controls.
  const retainedActions = new Map();
  list.querySelectorAll(".msg.assistant[data-id]").forEach((item) => {
    const actions = item.querySelector(":scope > .msg-actions");
    if (actions) retainedActions.set(item.dataset.id, actions);
  });

  const frag = document.createDocumentFragment();
  chat.messages.forEach((m) => {
    const item = buildMessage(chat, m);
    if (m.role === "assistant" && !m.thinking) {
      const previousActions = retainedActions.get(m.id);
      if (previousActions) {
        const newActions = item.querySelector(":scope > .msg-actions");
        if (newActions) newActions.replaceWith(previousActions);
        else item.appendChild(previousActions);
      }
    }
    frag.appendChild(item);
  });
  list.replaceChildren(frag);
  bindUserActionMenu(list);

  if (state.autoScroll) scrollToBottom(false);
}

/* ================= STREAMING DOM UPDATES ================= */

function ensureLiveMessage(chat, message) {
  const list = $("#messages");
  const welcome = $("#welcomeScreen");
  welcome?.classList.add("hidden");
  document.body.classList.add("has-messages");
  list?.classList.remove("hidden");

  let node = list.querySelector(`.msg[data-id="${message.id}"]`);
  if (!node) {
    node = buildMessage(chat, message);
    list.appendChild(node);
  }
  return node;
}

function scheduleLiveRender() {
  if (state.rafPending) return;
  state.rafPending = true;
  requestAnimationFrame(() => {
    state.rafPending = false;
    if (!state.liveNode) return;
    const body = state.liveNode.querySelector(".msg-body");
    if (!body) return;
    const rendered = renderMarkdown(state.liveText);
    body.replaceChildren(rendered);

    // Keep the thinking indicator below the live answer until the stream ends.
    body.appendChild(thinkingNode());
    maybeAutoScroll();
  });
}

function setThinking(chat, message, on) {
  const node = ensureLiveMessage(chat, message);
  const body = node.querySelector(".msg-body");
  if (!body) return;
  if (on) body.replaceChildren(thinkingNode());
  else body.replaceChildren();
  maybeAutoScroll();
}


function isImageGenerationRequest(text, images = []) {
  if (images.length) return false;

  const value = String(text || "").toLowerCase().trim();
  if (!value || /^(how|what|why|can you explain|kaise|kya hota)/i.test(value)) {
    return false;
  }

  const imageWord = /\b(image|picture|photo|illustration|artwork|wallpaper|drawing|poster|logo)\b|इमेज|तस्वीर|फोटो|चित्र|तसवीर/i.test(value);
  const createWord = /\b(create|generate|draw|make|design|paint|illustrate|banao|bana|banado|bana do|tayyar karo)\b|बनाओ|बना दो|बनाना|तैयार करो/i.test(value);

  return imageWord && createWord;
}

/* ================= SEND / STREAM ================= */

export function setActiveChat(id) {
  state.activeChatId = id;
  state.autoScroll = true;
  renderMessages();
  document.dispatchEvent(new CustomEvent("axon:chat-changed", { detail: { id } }));
}

export function newChat() {
  const chat = createChat();
  setActiveChat(chat.id);
  return chat;
}

export function ensureChat() {
  const chat = activeChat();
  if (chat) return chat;
  return newChat();
}

function titleFromText(text, images, video = null) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
  if (video) return video.name ? `Video: ${video.name}` : "Video chat";
  if (images && images.length) return images.length > 1 ? `${images.length} images` : "Image chat";
  return "New chat";
}

function errorFor(err) {
  if (!err) return { title: "Something went wrong", detail: "" };
  if (err instanceof AIError) {
    const map = {
      network: "Could not reach the AXON AI service. Check your internet connection.",
      timeout: "The AI service took too long to respond.",
      http: err.message,
      api: err.message,
      empty: "The AI service returned an empty answer.",
      parse: "The AI service returned an unreadable response.",
      nostream: "This browser cannot read streamed answers."
    };
    return {
      title: map[err.code] || err.message || "AXON could not answer",
      detail: err.detail || (err.status ? `HTTP ${err.status}` : "")
    };
  }
  return { title: err.message || "AXON could not answer", detail: "" };
}

async function runGeneration(chat, { assistantMessage, history, message, images, video = "", videoFrames = [] }) {
  state.streaming = true;
  state.controller = new AbortController();
  state.liveText = "";
  state.liveNode = null;
  /* the user message is delivered to the AI now — clear its "Sending..." status */
  const lastUser = [...chat.messages].reverse().find((m) => m.role === "user");
  if (lastUser && lastUser.pending) lastUser.pending = false;
  document.dispatchEvent(new CustomEvent("axon:stream-state", { detail: { streaming: true } }));

  assistantMessage.thinking = true;
  assistantMessage.error = null;
  assistantMessage.content = "";
  setThinking(chat, assistantMessage, true);

  const node = ensureLiveMessage(chat, assistantMessage);
  state.liveNode = node;

  try {
    const result = await sendChat({
      message,
      history,
      images,
      video,
      videoFrames,
      signal: state.controller.signal,
      onMeta: (meta) => {
        if (meta && meta.switching) {
          setThinkingLabel(`Switching to ${modelInfo(meta.to).label}…`);
        }
      },
      onDelta: (chunk) => {
        // The thinking dots remain visible below the text throughout streaming.
        // They are removed only by the final completed render.
        state.liveText += chunk;
        assistantMessage.content = state.liveText;
        scheduleLiveRender();
      }
    });

    assistantMessage.content = result.text || state.liveText;
    assistantMessage.thinking = false;
    assistantMessage.error = null;
    assistantMessage.model = result.model;
    state.streaming = false;
    state.liveNode = null;
    touchChat(chat);
    flushSaveChats();
    renderMessages();
    maybeAutoScroll();
    document.dispatchEvent(new CustomEvent("axon:chat-updated"));
    return true;
  } catch (err) {
    const aborted = err && err.code === "aborted";
    state.streaming = false;
    state.liveNode = null;

    if (aborted) {
      assistantMessage.thinking = false;
      assistantMessage.content = state.liveText || assistantMessage.content;
      if (!assistantMessage.content) {
        assistantMessage.error = { title: "Generation stopped", detail: "" };
      }
    } else {
      assistantMessage.thinking = false;
      /* Never save/display a truncated stream as a completed assistant reply. */
      assistantMessage.content = err && err.code === "incomplete" ? "" : (state.liveText || "");
      assistantMessage.error = errorFor(err);
      assistantMessage.failed = true;
      if (!assistantMessage.content) assistantMessage.content = "";
    }

    touchChat(chat);
    flushSaveChats();
    renderMessages();
    document.dispatchEvent(new CustomEvent("axon:chat-updated"));
    // The rendered error card already communicates the failure; avoid a duplicate toast.
    return false;
  } finally {
    state.controller = null;
    document.dispatchEvent(new CustomEvent("axon:stream-state", { detail: { streaming: false } }));
    syncComposerButtons();
  }
}

export function syncComposerButtons() {
  const send = $("#sendBtn");
  const stop = $("#stopBtn");
  if (!send || !stop) return;
  if (state.streaming) {
    send.classList.add("hidden");
    stop.classList.remove("hidden");
  } else {
    send.classList.remove("hidden");
    stop.classList.add("hidden");
  }
}

export function stopGeneration() {
  if (state.controller) {
    state.controller.abort(new DOMException("user stop", "AbortError"));
    toast("Generation stopped");
  }
}

/**
 * Send the composer content.
 * If `editingId` is set, the message is replaced and everything after it is
 * regenerated (old branch removed) instead of adding a duplicate.
 */
export async function sendMessage({ text, images = [], video = null, editingId = null }) {
  if (state.streaming) {
    toast("AXON is still answering — stop it first", "error");
    return;
  }
  const content = (text || "").trim();
  if (!content && !images.length && !video) return;

  /* offline: keep the message on screen and resume automatically */
  if (navigator.onLine === false) {
    if (video) {
      toast("Connect to the internet before sending a video.", "error");
      return;
    }
    queueOfflineSend({ text: content, images, editingId });
    return;
  }

  const chat = ensureChat();

  /* ---- edit branch: truncate and continue from the corrected message ---- */
  if (editingId) {
    const idx = chat.messages.findIndex((m) => m.id === editingId);
    if (idx === -1) return;
    chat.messages = chat.messages.slice(0, idx);
  }

  const userMessage = {
    id: uid("m"),
    role: "user",
    content: content || (video ? "Please analyze this video." : ""),
    images: [],
    time: Date.now(),
    rating: null,
    error: null,
    pending: video ? "video" : images.length ? "image" : true
  };
  chat.messages.push(userMessage);

  let videoFrames = [];
  if (video) {
    try {
      console.info("[axon] video-send: local-save-start", { sizeBytes: video.file?.size || 0 });
      const videoId = await saveVideo(video.file, {
        chatId: chat.id,
        messageId: userMessage.id,
        name: video.name,
        createdAt: userMessage.time
      });
      userMessage.video = {
        videoId,
        name: video.name || "video.mp4",
        type: "video/mp4",
        size: video.size || video.file.size,
        thumbnail: video.thumbnail || ""
      };
      console.info("[axon] video-send: local-save-complete");
      console.info("[axon] video-send: frame-sampling-start");
      videoFrames = await sampleVideoFrames(video.file);
      console.info("[axon] video-send: frame-sampling-complete", { frameCount: videoFrames.length });
    } catch (error) {
      console.error("[axon] video-send: local-preparation-failed", error);
      chat.messages = chat.messages.filter((message) => message.id !== userMessage.id);
      state.pendingVideo = video;
      renderPreviews();
      const messageInput = $("#messageInput");
      if (messageInput && content) {
        messageInput.value = content;
        autoGrow(messageInput);
      }
      toast(error?.message || "Could not save this video on your device.", "error");
      return;
    }
  }

  for (const image of images) {
    try {
      const imageId = await saveImage(image.dataUrl, {
        chatId: chat.id,
        messageId: userMessage.id,
        category: "uploaded",
        name: image.name || ""
      });
      userMessage.images.push({ imageId, name: image.name || "" });
    } catch (error) {
      console.warn("[axon] Upload image storage failed", error);
      userMessage.images.push({ dataUrl: image.dataUrl, name: image.name || "" });
    }
  }

  console.info("[axon] video-send: history-resolve-start");
  const history = await resolveMessageImages(chat.messages);
  console.info("[axon] video-send: history-resolve-complete", { messages: history.length });
  const previousGeneratedImage = [...chat.messages].reverse().find((m) =>
    m.role === "assistant" &&
    m.imageGeneration &&
    m.imageStatus === "done" &&
    (typeof m.generatedImage === "string" && m.generatedImage.startsWith("data:image/")) || m.generatedImageId
  );

  const editImageRequest = Boolean(
    !images.length && !video && previousGeneratedImage && isImageEditRequest(content)
  );
  const makeImage = !video && !editImageRequest && isImageGenerationRequest(content, images);

  const assistantMessage = {
    id: uid("m"),
    role: "assistant",
    content: "",
    images: [],
    time: Date.now(),
    rating: null,
    error: null,
    thinking: !makeImage && !editImageRequest,
    ...(makeImage || editImageRequest ? {
      imageGeneration: true,
      imageEdit: editImageRequest,
      ...(editImageRequest ? { sourceImageId: previousGeneratedImage.id } : {}),
      imageStatus: "generating",
      imagePrompt: content
    } : {})
  };
  chat.messages.push(assistantMessage);

  if (chat.autoTitle && chat.messages.filter((message) => message.role === "user").length === 1) {
    chat.title = titleFromText(content, images, video);
  }
  touchChat(chat);
  persistChats();
  state.lastSent = { text: content, images, video: userMessage.video || null, chatId: chat.id };

  /* user message is on screen immediately with a "Sending..." status */
  renderMessages();
  scrollToBottom(false);
  document.dispatchEvent(new CustomEvent("axon:chat-updated"));

  if (editImageRequest) {
    await runImageGeneration(chat, assistantMessage, content, await resolveImageData({ dataUrl: previousGeneratedImage.generatedImage, imageId: previousGeneratedImage.generatedImageId }));
  } else if (makeImage) {
    await runImageGeneration(chat, assistantMessage, content);
  } else {
    console.info("[axon] video-send: request-image-resolve-start");
    const requestImages = (await Promise.all(images.map(resolveImageData))).filter(Boolean);
    console.info("[axon] video-send: request-image-resolve-complete", { count: requestImages.length });

    if (
      previousGeneratedImage &&
      requestImages.length < 5 &&
      !requestImages.includes(previousGeneratedImage.generatedImage)
    ) {
      requestImages.push(await resolveImageData({ dataUrl: previousGeneratedImage.generatedImage, imageId: previousGeneratedImage.generatedImageId }));
    }

    console.info("[axon] video-send: generation-start", {
      hasVideo: videoFrames.length > 0,
      videoFrameCount: videoFrames.length
    });
    await runGeneration(chat, {
      assistantMessage,
      history,
      message: content || (video ? "Please analyze this video." : ""),
      images: requestImages,
      videoFrames
    });
  }

  if (isSignedIn()) queueOutbox({ kind: "chat", chatId: chat.id });
}

export async function regenerate(chat, messageId) {
  if (state.streaming) return;
  const target = chat.messages.find((m) => m.id === messageId);
  if (!target || target.role !== "assistant") return;
  if (target.imageGeneration) return regenerateImage(chat, target);

  const idx = chat.messages.indexOf(target);
  const before = chat.messages.slice(0, idx);
  const lastUser = [...before].reverse().find((m) => m.role === "user");

  chat.messages = before;
  const history = await resolveMessageImages(chat.messages);
  const assistantMessage = {
    id: uid("m"),
    role: "assistant",
    content: "",
    images: [],
    time: Date.now(),
    rating: null,
    error: null,
    thinking: true
  };
  chat.messages.push(assistantMessage);
  touchChat(chat);
  persistChats();
  renderMessages();

  await runGeneration(chat, {
    assistantMessage,
    history,
    message: lastUser ? lastUser.content : "",
    images: lastUser && lastUser.images ? (await Promise.all(lastUser.images.map(resolveImageData))).filter(Boolean) : [],
    videoFrames: lastUser?.video ? await sampleVideoFrames(await getVideoBlob(lastUser.video.videoId)) : []
  });
}

async function retryMessage(chat, messageId) {
  const msg = chat.messages.find((m) => m.id === messageId);
  if (!msg) return;
  await regenerate(chat, messageId);
}


/* ================= GENERATED IMAGE ACTIONS ================= */

async function getGeneratedImageBlob(message) {
  if (message?.generatedImageId) {
    const blob = await getImageBlob(message.generatedImageId);
    if (blob) return blob;
  }
  if (message?.generatedImage) {
    return fetch(message.generatedImage).then((r) => r.blob());
  }
  throw new Error("Image could not be found.");
}

async function downloadGeneratedImage(message) {
  try {
    const blob = await getGeneratedImageBlob(message);
    const ok = downloadFile("axon-generated-image.png", blob, blob.type || "image/png");
    if (!ok) throw new Error("Download could not start.");
    toast("Image download started");
  } catch (err) {
    toast(err.message || "Could not download image.", "error");
  }
}

async function shareGeneratedImage(message) {
  try {
    const blob = await getGeneratedImageBlob(message);
    const file = new File([blob], "axon-generated-image.png", {
      type: blob.type || "image/png"
    });
    if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
      await navigator.share({ files: [file], title: "AXON generated image" });
    } else {
      downloadFile("axon-generated-image.png", blob, blob.type || "image/png");
      toast("Image sharing is unavailable here; download started.");
    }
  } catch (err) {
    if (err?.name !== "AbortError") {
      toast(err.message || "Could not share image.", "error");
    }
  }
}

async function deleteGeneratedImage(chat, message) {
  const ok = await confirmDialog({
    title: "Delete generated image?",
    text: "This image will be removed from this conversation on this device. This cannot be undone.",
    okLabel: "Delete"
  });
  if (!ok) return;

  try {
    if (message.generatedImageId) await deleteImage(message.generatedImageId);
    message.generatedImageId = "";
    message.generatedImage = "";
    message.imageStatus = "deleted";
    touchChat(chat);
    flushSaveChats();
    closeImageViewer();
    renderMessages();
    document.dispatchEvent(new CustomEvent("axon:chat-updated"));
    toast("Image deleted");
  } catch (error) {
    toast(error?.message || "Could not delete image.", "error");
  }
}

async function runImageGeneration(chat, message, prompt, sourceImage = null) {
  if (state.streaming) return false;

  state.streaming = true;
  state.controller = new AbortController();
  const controller = state.controller;

  message.imageGeneration = true;
  message.imagePrompt = prompt;
  message.imageStatus = "generating";
  message.generatedImage = "";
  message.imageError = "";
  message.thinking = false;
  message.error = null;

  const lastUser = [...chat.messages].reverse().find((m) => m.role === "user");
  if (lastUser) lastUser.pending = false;

  touchChat(chat);
  persistChats();
  renderMessages();
  scrollToBottom(false);
  document.dispatchEvent(new CustomEvent("axon:stream-state", {
    detail: { streaming: true }
  }));

  try {
    const result = sourceImage
      ? await editImage({
          prompt,
          image: await resizeSourceImageForEdit(sourceImage),
          signal: controller.signal
        })
      : await generateImage({ prompt, signal: controller.signal });
    try {
      message.generatedImageId = await saveImage(result.image, {
        chatId: chat.id,
        messageId: message.id,
        category: "generated",
        prompt
      });
      message.generatedImage = "";
    } catch (storageError) {
      console.warn("[axon] IndexedDB save failed; keeping image in message", storageError);
      message.generatedImage = result.image;
      message.generatedImageId = "";
    }
    message.imageModel = result.model;
    message.imageStatus = "done";
    message.imageError = "";
    touchChat(chat);
    flushSaveChats();
    renderMessages();
    maybeAutoScroll();
    document.dispatchEvent(new CustomEvent("axon:chat-updated"));
    return true;
  } catch (err) {
    const aborted = err?.name === "AbortError" || err?.code === "aborted";
    message.imageStatus = "error";
    message.imageError = aborted ? "Generation stopped. Tap retry to try again." :
      (err?.message || "Image generation failed.");
    touchChat(chat);
    flushSaveChats();
    renderMessages();
    document.dispatchEvent(new CustomEvent("axon:chat-updated"));
    if (!aborted) toast(message.imageError, "error");
    return false;
  } finally {
    if (state.controller === controller) state.controller = null;
    state.streaming = false;
    document.dispatchEvent(new CustomEvent("axon:stream-state", {
      detail: { streaming: false }
    }));
    syncComposerButtons();
  }
}

async function regenerateImage(chat, message) {
  if (state.streaming || !message?.imagePrompt) return;

  if (message.imageEdit) {
    const source = chat.messages.find((m) => m.id === message.sourceImageId);
    if (!source?.generatedImage && !source?.generatedImageId) {
      toast("Original image for this edit could not be found.", "error");
      return;
    }
    const sourceImage = await resolveImageData({
      dataUrl: source.generatedImage,
      imageId: source.generatedImageId
    });
    return runImageGeneration(chat, message, message.imagePrompt, sourceImage);
  }

  return runImageGeneration(chat, message, message.imagePrompt);
}

/* ================= MESSAGE ACTIONS ================= */

export function rateMessage(chat, message, rating, button = null) {
  message.rating = message.rating === rating ? null : rating;
  touchChat(chat);
  persistChats();

  // Update only the clicked control. Re-rendering the full message list here
  // detaches the live streaming node and interrupts its in-place text updates.
  const actionRow = button?.closest(".msg-actions");
  if (actionRow) {
    actionRow.querySelectorAll('button[aria-label="Like answer"], button[aria-label="Dislike answer"]')
      .forEach((control) => control.classList.remove("active"));
    if (message.rating) button.classList.add("active");
  }

  if (message.rating) {
    haptic(10);
    toast(message.rating === "like" ? "Thanks for the feedback" : "Feedback noted");
  }
}

export async function shareMessage(message) {
  shareMessageSheet(message, { who: message.role === "user" ? store.profile.name || "You" : "AXON" });
}

export function startEdit(chat, messageId) {
  const msg = chat.messages.find((m) => m.id === messageId);
  if (!msg || msg.role !== "user") return;
  state.editingId = messageId;
  const input = $("#messageInput");
  input.value = msg.content;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  autoGrow(input);
  $("#editBanner")?.classList.remove("hidden");
  document.dispatchEvent(new CustomEvent("axon:edit-mode", { detail: { on: true } }));
}

export function cancelEdit() {
  state.editingId = null;
  $("#editBanner")?.classList.add("hidden");
  const input = $("#messageInput");
  if (input) {
    input.value = "";
    autoGrow(input);
  }
  document.dispatchEvent(new CustomEvent("axon:edit-mode", { detail: { on: false } }));
}



/* ================= OFFLINE QUEUE ================= */

/* Messages typed while offline are kept on screen and sent when the network returns. */
const offlineQueue = [];

function queueOfflineSend(payload) {
  offlineQueue.push(payload);
  const chat = ensureChat();
  if (payload.editingId) {
    const idx = chat.messages.findIndex((m) => m.id === payload.editingId);
    if (idx !== -1) chat.messages = chat.messages.slice(0, idx);
  }
  chat.messages.push({
    id: uid("m"),
    role: "user",
    content: payload.text,
    images: payload.images.map((i) => ({ dataUrl: i.dataUrl, name: i.name || "" })),
    time: Date.now(),
    rating: null,
    error: null,
    pending: "offline"
  });
  if (chat.autoTitle && payload.text && chat.messages.filter((message) => message.role === "user").length === 1) {
    chat.title = titleFromText(payload.text, payload.images);
  }
  touchChat(chat);
  persistChats();
  renderMessages();
  scrollToBottom(false);
  toast("Offline — message will send when you reconnect");
}

export function offlinePendingCount() {
  return offlineQueue.length;
}

export async function flushOfflineQueue() {
  if (!offlineQueue.length || navigator.onLine === false) return;
  if (state.streaming) return;
  const batch = offlineQueue.splice(0, offlineQueue.length);
  for (const payload of batch) {
    await sendMessage(payload);
  }
}

/* ================= COMPOSER ================= */

export function autoGrow(textarea) {
  if (!textarea) return;
  textarea.style.height = "auto";
  const height = Math.min(Math.max(textarea.scrollHeight, 42), 168);
  textarea.style.height = `${height}px`;
}

export function addPendingImages(images) {
  const max = 5;
  const room = max - state.pendingImages.length;
  if (room <= 0) {
    toast(`You can attach up to ${max} images`, "error");
    return;
  }
  state.pendingImages.push(...images.slice(0, room));
  renderPreviews();
}

export function clearPendingImages() {
  state.pendingImages = [];
  state.pendingVideo = null;
  renderPreviews();
}

export function pendingImages() {
  return state.pendingImages;
}

function renderPreviews() {
  const wrap = $("#previewImages");
  const box = $("#imagePreview");
  if (!wrap || !box) return;
  wrap.replaceChildren();
  if (!state.pendingImages.length && !state.pendingVideo) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  if (state.pendingVideo) {
    const video = state.pendingVideo;
    const item = el("div", "preview-video-item");
    if (video.thumbnail) {
      const thumb = el("img", "preview-video-thumb");
      thumb.src = video.thumbnail;
      thumb.alt = "Video thumbnail";
      item.appendChild(thumb);
    } else {
      item.appendChild(el("div", "video-preview-placeholder", "MP4"));
    }
    const details = el("div", "preview-video-details");
    details.appendChild(el("strong", null, video.name));
    details.appendChild(el("span", null, `${(video.size / (1024 * 1024)).toFixed(1)} MB · MP4`));
    item.appendChild(details);
    const removeVideo = el("button", "remove");
    removeVideo.type = "button";
    removeVideo.setAttribute("aria-label", "Remove video");
    removeVideo.appendChild(icon("i-x"));
    removeVideo.addEventListener("click", () => {
      state.pendingVideo = null;
      renderPreviews();
    });
    item.appendChild(removeVideo);
    wrap.appendChild(item);
  }
  state.pendingImages.forEach((img, index) => {
    const item = el("div", "preview-item");
    const thumb = el("img");
    thumb.src = img.dataUrl;
    thumb.alt = img.name || `Attachment ${index + 1}`;
    item.appendChild(thumb);

    const remove = el("button", "remove");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove attachment ${index + 1}`);
    remove.appendChild(icon("i-x"));
    remove.addEventListener("click", (e) => {
      e.stopPropagation();
      state.pendingImages.splice(index, 1);
      renderPreviews();
    });
    item.appendChild(remove);
    wrap.appendChild(item);
  });
}

async function prepareVideoFile(file) {
  if (!file || file.size <= 0) throw new Error("The selected video is empty.");
  if (file.size > 20 * 1024 * 1024) throw new Error("MP4 videos must be 20 MB or smaller.");

  const url = URL.createObjectURL(file);
  let thumbnail = "";
  const player = document.createElement("video");
  player.muted = true;
  player.playsInline = true;
  player.preload = "auto";

  try {
    // Attach listeners before src: Android can dispatch media events immediately.
    const metadata = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Video preview timed out.")), 12000);
      player.addEventListener("loadedmetadata", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      player.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not preview this MP4 video."));
      }, { once: true });
    });
    player.src = url;
    player.load();
    await metadata;

    const duration = Number(player.duration);
    if (!player.videoWidth || !player.videoHeight || !Number.isFinite(duration) || duration <= 0) {
      throw new Error("Video dimensions are unavailable.");
    }

    if (player.readyState < 2) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Video frame preview timed out.")), 12000);
        player.addEventListener("loadeddata", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        player.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("Could not decode the video preview frame."));
        }, { once: true });
      });
    }

    // Register seeked before changing currentTime to avoid missing fast Android decoder events.
    const seeked = new Promise(resolve => {
      const timer = setTimeout(resolve, 2500);
      player.addEventListener("seeked", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    player.currentTime = Math.min(0.12, duration / 2);
    await seeked;
    if (typeof player.requestVideoFrameCallback === "function") {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        player.requestVideoFrameCallback(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    const width = player.videoWidth;
    const height = player.videoHeight;
    const scale = Math.min(1, 480 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (context) {
      context.drawImage(player, 0, 0, canvas.width, canvas.height);
      thumbnail = canvas.toDataURL("image/jpeg", 0.76);
    }
  } catch (error) {
    console.info("[axon] Video thumbnail unavailable; filename preview will be used.", error);
  } finally {
    player.pause();
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(url);
  }

  const mp4File = file.type === "video/mp4"
    ? file
    : new File([file], file.name || "video.mp4", { type: "video/mp4", lastModified: file.lastModified });
  return { file: mp4File, name: file.name || "video.mp4", size: file.size, thumbnail };
}

export function initChatComposer() {
  const input = $("#messageInput");
  const sendBtn = $("#sendBtn");
  const stopBtn = $("#stopBtn");
  const attachBtn = $("#attachBtn");
  const fileInput = $("#fileInput");

  const submit = async () => {
    if (state.streaming) return;
    const text = input ? input.value : "";
    const images = [...state.pendingImages];
    const video = state.pendingVideo;
    if (!text.trim() && !images.length && !video) return;
    if (video && navigator.onLine === false) {
      toast("Connect to the internet before sending a video.", "error");
      return;
    }
    const editingId = state.editingId;
    if (input) {
      input.value = "";
      autoGrow(input);
    }
    clearPendingImages();
    if (editingId) {
      state.editingId = null;
      $("#editBanner")?.classList.add("hidden");
      document.dispatchEvent(new CustomEvent("axon:edit-mode", { detail: { on: false } }));
    }
    await sendMessage({ text, images, video, editingId });
  };

  sendBtn?.addEventListener("click", submit);
  stopBtn?.addEventListener("click", stopGeneration);
  $("#cancelEditBtn")?.addEventListener("click", cancelEdit);

  input?.addEventListener("input", () => autoGrow(input));

  input?.addEventListener("keydown", (e) => {
    // Enter inserts a newline; sending is handled by the send button.
    if (e.key === "Enter" && !e.isComposing) {
      requestAnimationFrame(() => autoGrow(input));
    }
  });

  attachBtn?.addEventListener("click", () => fileInput?.click());

  fileInput?.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const videoFiles = files.filter((file) => file.type.startsWith("video/") || file.name.toLowerCase().endsWith(".mp4"));
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    const unsupported = files.filter((file) => !videoFiles.includes(file) && !imageFiles.includes(file));
    if (unsupported.length) toast("Only images and MP4 videos are supported.", "error");
    if (videoFiles.length > 1) toast("Only one video can be attached per message. The first video was selected.", "error");
    const selectedVideo = videoFiles[0];
    if (selectedVideo) {
      const fileName = String(selectedVideo.name || "").toLowerCase();
      const mimeType = String(selectedVideo.type || "").toLowerCase();
      const hasMp4Extension = fileName.endsWith(".mp4");
      const hasSupportedMime = !mimeType || mimeType === "video/mp4" || mimeType === "application/octet-stream";
      if (!hasMp4Extension || !hasSupportedMime) {
        toast("Please choose a valid MP4 video.", "error");
      } else {
        try {
          state.pendingVideo = await prepareVideoFile(selectedVideo);
          renderPreviews();
        } catch (error) {
          toast(error.message || "Could not prepare this video.", "error");
        }
      }
    }
    if (imageFiles.length) {
      const { prepareFiles } = await import("./images.js");
      const { images, errors } = await prepareFiles(imageFiles);
      if (images.length) addPendingImages(images);
      if (errors.length) toast(errors[0], "error");
    }
    e.target.value = "";
  });

  /* paste images straight into the composer */
  input?.addEventListener("paste", async (e) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (!files.length) return;
    e.preventDefault();
    const { prepareFiles } = await import("./images.js");
    const { images, errors } = await prepareFiles(files);
    if (images.length) addPendingImages(images);
    if (errors.length) toast(errors[0], "error");
  });

  document.addEventListener("axon:stream-state", () => syncComposerButtons());
  document.addEventListener("axon:edit-mode", (e) => {
    const on = !!(e.detail && e.detail.on);
    $("#editBanner")?.classList.toggle("hidden", !on);
  });

  syncComposerButtons();
  renderPreviews();
}

/* ================= EXPORT ================= */

export function shareChat(chat) {
  shareChatSheet(chat, { markdown: chatToMarkdown(chat) });
}

export function chatToMarkdown(chat) {
  const lines = [`# ${chat.title}`, "", `_Exported from AXON AI · ${new Date().toLocaleString()}_`, ""];
  chat.messages.forEach((m) => {
    const who = m.role === "user" ? store.profile.name || "You" : "AXON";
    lines.push(`## ${who}`);
    if (m.images && m.images.length) {
      lines.push(`_${m.images.length} image attachment(s)_`);
    }
    if (m.video?.name) lines.push(`_Video attachment: ${m.video.name}_`);
    lines.push("", m.content || "", "");
  });
  return lines.join("\n");
}

export function exportChat(chat) {
  const name = `${(chat.title || "axon-chat").replace(/[^\w\-]+/g, "-").toLowerCase()}.md`;
  const ok = downloadFile(name, chatToMarkdown(chat), "text/markdown");
  toast(ok ? "Conversation exported" : "Export failed", ok ? "" : "error");
}

export function exportChatJSON(chat) {
  const name = `${(chat.title || "axon-chat").replace(/[^\w\-]+/g, "-").toLowerCase()}.json`;
  const ok = downloadFile(name, JSON.stringify(chat, null, 2), "application/json");
  toast(ok ? "Conversation exported" : "Export failed", ok ? "" : "error");
}

export function exportAllChats() {
  const ok = downloadFile(
    `axon-chats-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ app: "AXON AI", exportedAt: new Date().toISOString(), chats: store.chats }, null, 2),
    "application/json"
  );
  toast(ok ? `Exported ${store.chats.length} conversation(s)` : "Export failed", ok ? "" : "error");
}

export { setMarkdown };


/* ---------- FLUX image editing helpers ---------- */
function isImageEditRequest(text) {
  const value = String(text || "").toLowerCase().trim();
  if (!value || /^(how|what|why|can you explain|kaise|kya hota|is this|what is)/i.test(value)) return false;

  return /\b(edit|change|modify|remove|erase|replace|add|insert|put|make it|turn it|convert|transform|background|lighting|colour|color|sky|moon|sunset|sunrise|night|daytime|blur|sharpen|crop|redesign)\b|badal|badlo|jodo|hatao|lagao|kar do|bana do/i.test(value);
}

async function resizeSourceImageForEdit(dataUrl) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error("Could not open the source image for editing."));
    img.src = dataUrl;
  });

  const scale = Math.min(1, 511 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.floor(img.naturalHeight * scale));

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Image editing is not supported by this browser.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  return canvas.toDataURL("image/jpeg", 0.88);
}
