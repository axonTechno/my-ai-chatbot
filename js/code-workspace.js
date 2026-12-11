/* AXON Code: a single persistent coding conversation, separate from normal chat. */
import { sendChat } from "./ai.js";
import { renderMarkdown } from "./markdown.js";
import { openSidebar, closeSidebar } from "./sidebar.js";
import { copyText, toast, openMenu, confirmDialog } from "./ui.js";

const STORAGE_KEY = "axon_code_chat_v1";
const CODING_SYSTEM = [
  "You are AXON Code, a highly capable software engineering assistant.",
  "Help with programming, debugging, code review, architecture, and project planning.",
  "Give correct, practical solutions. Explain important decisions clearly.",
  "When writing code, use fenced code blocks with language labels.",
  "When information is missing, ask a focused clarifying question instead of inventing project details.",
  "Never claim to have edited, run, or tested files unless a connected tool actually did so."
].join(" ");

let messages = [];
let busy = false;
let controller = null;
let activeAssistantId = null;
let conversationVisible = false;

const CODE_MODEL_KEY = "axon_code_model_v1";
const CODE_MODELS = [
  { id: "auto", label: "AXON Auto", image: "./axon_newlogo.png", brand: "AXON", ability: "Automatically selects an available model for your coding task." },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", image: "https://cdn.simpleicons.org/googlegemini/8E75B2", brand: "Google Gemini", ability: "Fast everyday coding, explanations and quick debugging." },
  { id: "glm-4.7-flash", label: "GLM-4.7 Flash", image: "https://z-cdn.chatglm.cn/z-ai/static/logo.svg", brand: "Z.ai", ability: "Useful for code generation, debugging and structured problem-solving." },
  { id: "nemotron-3-ultra-free", label: "Nemotron 3 Ultra (Free)", image: "https://cdn.simpleicons.org/nvidia/76B900", brand: "NVIDIA", ability: "Advanced coding agents, deep reasoning and up to 1M-token context. Free endpoint; rate limits apply." }
];
let selectedCodeModel = (() => {
  try { return localStorage.getItem(CODE_MODEL_KEY) || "auto"; }
  catch { return "auto"; }
})();

const $ = (selector) => document.querySelector(selector);
function closeCodeSearch() {
  document.querySelector(".code-search-overlay")?.remove();
}

function openCodeSearch() {
  closeCodeSearch();
  const overlay = document.createElement("section");
  overlay.className = "code-search-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Search in AXON Code chat");
  const header = document.createElement("div");
  header.className = "code-search-header";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "code-search-back";
  back.setAttribute("aria-label", "Close search");
  back.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
  back.addEventListener("click", closeCodeSearch);
  const input = document.createElement("input");
  input.type = "search";
  input.className = "code-search-input";
  input.placeholder = "Search in chat";
  input.setAttribute("aria-label", "Search messages");
  input.autocomplete = "off";
  const results = document.createElement("div");
  results.className = "code-search-results";
  const updateResults = () => {
    const query = input.value.trim().toLocaleLowerCase();
    results.replaceChildren();
    if (!query) {
      const hint = document.createElement("p");
      hint.className = "code-search-hint";
      hint.textContent = "Search messages in this conversation";
      results.appendChild(hint);
      return;
    }
    const matches = messages.map((message) => message).filter((message) => message.content.toLocaleLowerCase().includes(query));
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "code-search-hint";
      empty.textContent = "No matching messages";
      results.appendChild(empty);
      return;
    }
    const count = document.createElement("p");
    count.className = "code-search-count";
    count.textContent = matches.length + (matches.length === 1 ? " result" : " results");
    results.appendChild(count);
    matches.forEach((message) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "code-search-result";
      const role = document.createElement("span");
      role.className = "code-search-result-role";
      role.textContent = message.role === "user" ? "You" : "AXON";
      const snippet = document.createElement("span");
      snippet.className = "code-search-result-snippet";
      const flat = message.content.replace(/\\s+/g, " ").trim();
      const at = flat.toLocaleLowerCase().indexOf(query);
      const start = Math.max(0, at - 55);
      snippet.textContent = (start ? "… " : "") + flat.slice(start, start + 190) + (flat.length > start + 190 ? " …" : "");
      item.append(role, snippet);
      item.addEventListener("click", () => {
        conversationVisible = true;
        render();
        closeCodeSearch();
        requestAnimationFrame(() => {
          const target = document.querySelector('[data-code-message-id="' + CSS.escape(String(message.id)) + '"]');
          target?.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      });
      results.appendChild(item);
    });
  };
  input.addEventListener("input", updateResults);
  header.append(back, input);
  overlay.append(header, results);
  document.body.appendChild(overlay);
  updateResults();
  requestAnimationFrame(() => input.focus());
  overlay.addEventListener("keydown", (event) => { if (event.key === "Escape") closeCodeSearch(); });
}

function openCodeTopMenu(anchor) {
  openMenu([
    { label: "Search in chat", icon: "i-search", onClick: openCodeSearch },
    { separator: true },
    { label: "Delete all chat", icon: "i-trash", danger: true, onClick: async () => {
      if (busy) { toast("Stop the current response before deleting the chat"); return; }
      const ok = await confirmDialog({ title: "Delete all AXON Code chat?", text: "This permanently clears the coding conversation stored on this device.", okLabel: "Delete all", danger: true });
      if (!ok) return;
      messages = []; conversationVisible = false; saveMessages(); render(); toast("AXON Code chat deleted");
    }}
  ], anchor);
}


function paintCodeModel() {
  const model = CODE_MODELS.find((item) => item.id === selectedCodeModel) || CODE_MODELS[0];
  const label = $("#codeModelLabel");
  if (label) label.textContent = model.label;
  const logo = $("#codeModelLogo");
  if (logo) {
    logo.src = model.image;
    logo.alt = model.brand + " logo";
    logo.hidden = false;
    logo.onerror = () => { logo.hidden = true; };
  }
}

function closeCodeModelSheet() {
  document.querySelector(".code-model-sheet-backdrop")?.remove();
  document.querySelector(".code-model-sheet")?.remove();
}

function openCodeModelMenu() {
  closeCodeModelSheet();
  const backdrop = document.createElement("button");
  backdrop.type = "button";
  backdrop.className = "code-model-sheet-backdrop";
  backdrop.setAttribute("aria-label", "Close model selector");
  backdrop.addEventListener("click", closeCodeModelSheet);

  const sheet = document.createElement("section");
  sheet.className = "code-model-sheet";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.setAttribute("aria-label", "Choose AXON Code model");

  const header = document.createElement("div");
  header.className = "code-model-sheet-header";
  const handle = document.createElement("span");
  handle.className = "code-model-sheet-handle";
  const title = document.createElement("h2");
  title.textContent = "Choose a model";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "code-model-sheet-close";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  close.addEventListener("click", closeCodeModelSheet);
  header.append(handle, title, close);

  const list = document.createElement("div");
  list.className = "code-model-sheet-list";
  CODE_MODELS.forEach((model) => {
    const option = document.createElement("button");
    option.type = "button";
    option.className = "code-model-option";
    if (model.id === selectedCodeModel) option.classList.add("is-selected");

    const logo = document.createElement("img");
    logo.className = "code-model-option-logo";
    logo.src = model.image;
    logo.alt = model.brand + " logo";
    logo.addEventListener("error", () => { logo.hidden = true; });

    const copy = document.createElement("span");
    copy.className = "code-model-option-copy";
    const name = document.createElement("span");
    name.className = "code-model-option-name";
    name.textContent = model.label;
    const ability = document.createElement("span");
    ability.className = "code-model-option-ability";
    ability.textContent = model.ability;
    copy.append(name, ability);

    const check = document.createElement("span");
    check.className = "code-model-option-check";
    check.textContent = model.id === selectedCodeModel ? "✓" : "";
    option.append(logo, copy, check);
    option.addEventListener("click", () => {
      selectedCodeModel = model.id;
      try { localStorage.setItem(CODE_MODEL_KEY, selectedCodeModel); } catch {}
      paintCodeModel();
      closeCodeModelSheet();
      toast(model.id === "auto" ? "AXON Auto selected" : "Model selected. Provider availability depends on Worker configuration.");
    });
    list.appendChild(option);
  });

  sheet.append(header, list);
  document.body.append(backdrop, sheet);
  document.addEventListener("keydown", function onEscape(event) {
    if (event.key === "Escape") {
      closeCodeModelSheet();
      document.removeEventListener("keydown", onEscape);
    }
  });
}

function loadMessages() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    messages = Array.isArray(value) ? value.filter((m) =>
      m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string"
    ) : [];
  } catch { messages = []; }
}
function saveMessages() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(messages)); }
  catch (error) { console.warn("[axon-code] could not save conversation", error); }
}
function render(forceScroll = false) {
  const welcome = $("#codeWelcome");
  const list = $("#codeMessages");
  if (!welcome || !list) return;
  const area = $("#codeChatArea");
  const hasMessages = conversationVisible && messages.length > 0;
  welcome.classList.toggle("hidden", hasMessages);
  list.classList.toggle("hidden", !hasMessages);
  list.replaceChildren();
  messages.forEach((message, index) => {
    const node = document.createElement("article");
    node.className = "code-message " + message.role;
    node.dataset.codeMessageId = String(message.id || index);
    if (message.role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "code-user-bubble";
      const content = document.createElement("div");
      content.className = "code-user-content";
      content.textContent = message.content;
      bubble.appendChild(content);
      const more = document.createElement("button");
      more.type = "button";
      more.className = "code-user-more";
      more.setAttribute("aria-label", "Message options");
      more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="19" r="1.5" fill="currentColor"/></svg>';
      more.addEventListener("click", (event) => {
        event.stopPropagation();
        openUserMenu(message, index, more);
      });
      bubble.appendChild(more);
      let pressTimer;
      let longPressed = false;
      bubble.addEventListener("pointerdown", () => {
        longPressed = false;
        pressTimer = setTimeout(() => { longPressed = true; openUserMenu(message, index, more); }, 480);
      });
      ["pointerup","pointerleave","pointercancel"].forEach(type => bubble.addEventListener(type, () => clearTimeout(pressTimer)));
      node.appendChild(bubble);
    } else {
      const body = document.createElement("div");
      body.className = "msg-body";
      if (message.content) body.appendChild(renderMarkdown(message.content));
      else if (busy && message.id === activeAssistantId) {
        const thinking = document.createElement("div");
        thinking.className = "code-thinking";
        thinking.setAttribute("aria-label", "AXON is thinking");
        thinking.innerHTML = "<span></span><span></span><span></span>";
        body.appendChild(thinking);
      }
      node.appendChild(body);
      if (message.stopped) {
        const stopped = document.createElement("div");
        stopped.className = "code-thinking-stopped";
        stopped.textContent = "Thinking stopped";
        node.appendChild(stopped);
      }
      if (message.modelInfo) {
        const modelInfo = message.modelInfo;
        const model = CODE_MODELS.find((item) =>
          item.id === modelInfo.requested ||
          (item.id === "auto" && (modelInfo.requested === "auto" || String(modelInfo.model || "").includes("nemotron-3.5-super-vl"))) ||
          (item.id === "glm-4.7-flash" && String(modelInfo.model || "").includes("glm-4.7")) ||
          (item.id === "gemini-3.8-flash" && String(modelInfo.model || "").includes("gemini")) ||
          (item.id === "qwen3-coder-next" && String(modelInfo.model || "").includes("qwen"))
        );
        if (model) {
          const attribution = document.createElement("div");
          attribution.className = "code-model-attribution";
          const logo = document.createElement("img");
          logo.src = model.image;
          logo.alt = "";
          logo.loading = "lazy";
          logo.onerror = () => { logo.hidden = true; };
          const label = document.createElement("span");
          label.textContent = model.label;
          attribution.append(logo, label);
          node.appendChild(attribution);
        }
      }
      if (message.content && !message.pending && !message.error && !busy) {
        const actions = document.createElement("div");
        actions.className = "code-ai-actions";
        const addAction = (icon, label, callback, active = false) => {
          const button = document.createElement("button");
          button.type = "button";
          button.setAttribute("aria-label", label);
          button.title = label;
          button.classList.toggle("active", active);
          button.innerHTML = icon;
          button.addEventListener("click", callback);
          actions.appendChild(button);
        };
        addAction('<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>', "Copy", async () => toast(await copyText(message.content) ? "Copied" : "Could not copy"));
        addAction('<svg viewBox="0 0 24 24"><path d="M7 10v10H4V10zM7 10l5-7a2 2 0 0 1 2 2l-1 5h5a2 2 0 0 1 2 2l-2 7a2 2 0 0 1-2 1H7"/></svg>', "Like", () => { message.rating = message.rating === "like" ? null : "like"; saveMessages(); render(); }, message.rating === "like");
        addAction('<svg viewBox="0 0 24 24"><path d="M7 14V4H4v10zM7 14l5 7a2 2 0 0 0 2-2l-1-5h5a2 2 0 0 0 2-2l-2-7a2 2 0 0 0-2-1H7"/></svg>', "Dislike", () => { message.rating = message.rating === "dislike" ? null : "dislike"; saveMessages(); render(); }, message.rating === "dislike");
        if (index === messages.length - 1) addAction('<svg viewBox="0 0 24 24"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9A7 7 0 0 1 18 6l2 6M4 12l2 6a7 7 0 0 0 12.4-3"/></svg>', "Retry", () => retryAssistant(message.id));
        node.appendChild(actions);
      }
    }
    list.appendChild(node);
  });
  if (area) {
    requestAnimationFrame(() => {
      if (forceScroll) {
        // Place the newest user message in the upper-middle, like a fresh ChatGPT turn.
        const userMessages = list.querySelectorAll(".code-message.user");
        const latestUser = userMessages[userMessages.length - 1];
        if (latestUser) {
          const userTopInViewport = latestUser.getBoundingClientRect().top - area.getBoundingClientRect().top;
          const targetTop = Math.max(0, area.scrollTop + userTopInViewport - area.clientHeight * 0.27);
          area.scrollTo({ top: targetTop, behavior: "smooth" });
        }
        return;
      }

      // Keep short exchanges anchored in place. Once the reply grows past the
      // visible area, gently follow its newest content instead of jumping to bottom.
      const lastMessage = list.lastElementChild;
      if (lastMessage) {
        const areaBottom = area.getBoundingClientRect().bottom - 76;
        const messageBottom = lastMessage.getBoundingClientRect().bottom;
        if (messageBottom > areaBottom) {
          area.scrollTo({
            top: area.scrollTop + messageBottom - areaBottom,
            behavior: "smooth"
          });
        }
      }
    });
  }
}
function openUserMenu(message, index, anchor) {
  openMenu([
    { label: "Copy message", icon: "i-copy", onClick: async () => toast(await copyText(message.content) ? "Copied" : "Could not copy") },
    { label: "Edit message", icon: "i-edit", onClick: () => {
      messages = messages.slice(0, index);
      saveMessages(); render();
      const input = $("#codeMessageInput");
      if (input) { input.value = message.content; input.focus(); input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight,150)+"px"; }
    }}
  ], anchor);
}
async function retryAssistant(messageId) {
  if (busy) return;
  const index = messages.findIndex(m => m.id === messageId);
  if (index < 1) return;
  const user = messages[index - 1];
  if (user.role !== "user") return;
  messages = messages.slice(0, index);
  conversationVisible = true;
  const assistant = { id: crypto.randomUUID(), role: "assistant", content: "", pending: true, time: Date.now() };
  messages.push(assistant);
  await requestAssistant(user.content, assistant);
}
async function submitMessage() {
  if (busy) return;
  const input = $("#codeMessageInput");
  const text = (input?.value || "").trim();
  if (!text) return;
  if (navigator.onLine === false) { toast("Connect to the internet to send a coding message"); return; }
  const user = { id: crypto.randomUUID(), role: "user", content: text, time: Date.now() };
  const assistant = { id: crypto.randomUUID(), role: "assistant", content: "", pending: true, time: Date.now() };
  messages.push(user, assistant);
  conversationVisible = true;
  saveMessages(); render(true);
  input.value = ""; input.style.height = "auto";
  await requestAssistant(text, assistant);
}
async function requestAssistant(text, assistant) {
  activeAssistantId = assistant.id;
  setBusy(true);
  controller = new AbortController();
  try {
    const history = [
      { role: "system", content: CODING_SYSTEM },
      ...messages.filter(m => m.id !== assistant.id).map(({ role, content }) => ({ role, content }))
    ];
    const result = await sendChat({
      message: text, history, model: selectedCodeModel, signal: controller.signal,
      allowFallback: false,
      onMeta: (meta) => {
        if (meta?.model) {
          assistant.modelInfo = {
            model: meta.model,
            requested: meta.modelRequested || (selectedCodeModel !== "auto" ? selectedCodeModel : null),
            provider: meta.provider || null
          };
          saveMessages();
          render();
        }
      },
      onDelta: (chunk) => {
        assistant.pending = false;
        assistant.content += chunk;
        saveMessages(); render();
      }
    });
    if (!assistant.content && result?.text) assistant.content = result.text;
    assistant.pending = false;
    if (!assistant.content) assistant.content = "I couldn't generate a response. Please retry.";
    saveMessages(); render();
  } catch (error) {
    assistant.pending = false;
    if (error?.code === "aborted" || controller?.signal.aborted) {
      assistant.stopped = true;
      assistant.error = false;
    } else {
      assistant.error = true;
      assistant.content = error?.message || "I couldn't complete that request. Please try again.";
    }
    saveMessages(); render();
  } finally {
    controller = null; activeAssistantId = null; setBusy(false);
    $("#codeMessageInput")?.focus();
  }
}

function stopGeneration() {
  if (!busy || !controller) return;
  controller.abort();
}

function setBusy(value) {
  busy = Boolean(value);
  const button = $("#codeSendButton");
  if (button) {
    button.disabled = false;
    button.setAttribute("aria-label", busy ? "Stop generating" : "Send message");
    button.title = busy ? "Stop generating" : "Send message";
    button.innerHTML = busy
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" stroke="none"/></svg>'
      : '<svg aria-hidden="true"><use href="#i-arrow-up"/></svg>';
    button.classList.toggle("is-stop", busy);
  }
  const input = $("#codeMessageInput");
  if (input) input.disabled = busy;
  render();
}

function openCodeWorkspace() {
  const page = $("#axonCodePage");
  const main = $("#main");
  if (!page || !main) return;
  closeSidebar();
  document.querySelectorAll(".full-page").forEach((item) => item.classList.add("hidden"));
  main.classList.add("hidden");
  page.classList.remove("hidden");
  const menu = $("#codeMenuBtn");
  menu?.setAttribute("aria-expanded", "false");
  conversationVisible = false;
  render();
}

function closeCodeWorkspace() {
  $("#axonCodePage")?.classList.add("hidden");
  $("#main")?.classList.remove("hidden");
}

export function initCodeWorkspace() {
  loadMessages();
  render();
  paintCodeModel();

  $("#codeModelButton")?.addEventListener("click", () => openCodeModelMenu());
  $("#axonCodeBtn")?.addEventListener("click", openCodeWorkspace);

  const topMenu = document.createElement("button");
  topMenu.type = "button";
  topMenu.id = "codeTopMenuBtn";
  topMenu.className = "code-top-menu-button";
  topMenu.setAttribute("aria-label", "More chat options");
  topMenu.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="19" r="1.7" fill="currentColor"/></svg>';
  $("#axonCodePage")?.appendChild(topMenu);
  topMenu.addEventListener("click", (event) => { event.stopPropagation(); openCodeTopMenu(topMenu); });

  $("#codeMenuBtn")?.addEventListener("click", () => {
    const opening = !document.querySelector("#sidebar")?.classList.contains("open");
    if (opening) openSidebar();
    else closeSidebar();
    $("#codeMenuBtn")?.setAttribute("aria-expanded", String(opening));
  });

  $("#codeSendButton")?.addEventListener("click", () => {
    if (busy) stopGeneration();
    else submitMessage();
  });

  $("#codeComposerForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitMessage();
  });

  $("#codeMessageInput")?.addEventListener("input", (event) => {
    const input = event.currentTarget;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 150) + "px";
  });

  $("#codeMessageInput")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submitMessage();
    }
  });

  // Any normal navigation or recent-chat selection exits the isolated code view.
  document.addEventListener("click", (event) => {
    const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement || null;
    if (!target || target.closest("#axonCodeBtn") || target.closest("#codeMenuBtn")) return;
    if (target.closest("#sidebar") || target.closest("[data-back]")) closeCodeWorkspace();
  }, true);

  document.addEventListener("axon:chat-changed", closeCodeWorkspace);
  document.addEventListener("axon:open-account", closeCodeWorkspace);
  document.addEventListener("axon:open-settings", closeCodeWorkspace);
}
