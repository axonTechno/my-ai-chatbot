/* AXON Code: a single persistent coding conversation, separate from normal chat. */
import { sendChat } from "./ai.js";
import { renderMarkdown } from "./markdown.js";
import { openSidebar, closeSidebar } from "./sidebar.js";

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

const $ = (selector) => document.querySelector(selector);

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
function render() {
  const welcome = $("#codeWelcome");
  const list = $("#codeMessages");
  if (!welcome || !list) return;
  const hasMessages = messages.length > 0;
  welcome.classList.toggle("hidden", hasMessages);
  list.classList.toggle("hidden", !hasMessages);
  list.replaceChildren();
  for (const message of messages) {
    const node = document.createElement("article");
    node.className = "code-message " + message.role;
    if (message.role === "user") node.textContent = message.content;
    else {
      const body = document.createElement("div");
      body.className = "msg-body";
      body.appendChild(renderMarkdown(message.content));
      node.appendChild(body);
    }
    list.appendChild(node);
  }
  const area = $("#codeChatArea");
  if (area) area.scrollTop = area.scrollHeight;
}
function setBusy(value) {
  busy = value;
  const button = $("#codeSendButton");
  const input = $("#codeMessageInput");
  if (button) button.disabled = value;
  if (input) input.disabled = value;
}
async function submitMessage() {
  if (busy) return;
  const input = $("#codeMessageInput");
  const text = (input?.value || "").trim();
  if (!text) return;
  if (navigator.onLine === false) {
    const node = document.createElement("article");
    node.className = "code-message assistant";
    node.textContent = "Connect to the internet to send a coding message.";
    $("#codeMessages")?.appendChild(node);
    return;
  }
  messages.push({ role: "user", content: text, time: Date.now() });
  const assistant = { role: "assistant", content: "", time: Date.now() };
  messages.push(assistant);
  saveMessages();
  render();
  input.value = "";
  input.style.height = "auto";
  setBusy(true);
  controller = new AbortController();
  try {
    const history = [
      { role: "system", content: CODING_SYSTEM },
      ...messages.slice(0, -1).map(({ role, content }) => ({ role, content }))
    ];
    const result = await sendChat({
      message: text,
      history,
      signal: controller.signal,
      onDelta: (chunk) => {
        assistant.content += chunk;
        saveMessages();
        render();
      }
    });
    if (!assistant.content && result?.text) assistant.content = result.text;
    saveMessages();
    render();
  } catch (error) {
    if (error?.code !== "aborted") {
      assistant.content = error?.message || "I couldn't complete that request. Please try again.";
      assistant.error = true;
      saveMessages();
      render();
    }
  } finally {
    controller = null;
    setBusy(false);
    input?.focus();
  }
}
export function initCodeWorkspace() {
  loadMessages();
  render();
  $("#axonCodeBtn")?.addEventListener("click", () => {
    $("#axonCodePage")?.classList.remove("hidden");
    closeSidebar();
    render();
  });
  $("#codeMenuBtn")?.addEventListener("click", () => {
    $("#codeMenuBtn")?.setAttribute("aria-expanded", "true");
    openSidebar();
  });
  $("#sidebarOverlay")?.addEventListener("click", () => {
    $("#codeMenuBtn")?.setAttribute("aria-expanded", "false");
  });
  ["#newChatBtn", "#generateImagesBtn", "#yourImagesBtn", "#settingsBtn", "#accountBtn"].forEach((selector) => {
    $(selector)?.addEventListener("click", () => {
      $("#axonCodePage")?.classList.add("hidden");
    });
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
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("#codeComposerForm")?.requestSubmit();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#axonCodePage")?.classList.contains("hidden")) {
      if (!$("#sidebar")?.classList.contains("open")) $("#axonCodePage")?.classList.add("hidden");
    }
  });
  window.addEventListener("pagehide", saveMessages);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveMessages();
  });
}
