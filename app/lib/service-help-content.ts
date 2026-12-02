import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type FaqItem = { question: string; answer: string };
export type HelpBlock = { kind: "paragraph" | "heading" | "subheading"; text: string } | { kind: "list"; ordered: boolean; items: string[] } | { kind: "video"; source: string; poster: string; fallbackUrl: string; title: string; posterArtwork?: "tilda-image-link" | "html-editor" | "tilda-site-styles" };
export type ServiceHelpContent = Record<"image-optimizer" | "html-content-editor", { instruction: HelpBlock[]; faq: FaqItem[] }>;

export const IMAGE_OPTIMIZER_FAQ: FaqItem[] = [
  { question: "Какие форматы поддерживаются?", answer: "Можно загрузить HEIC, HEIF, JPEG, PNG, WebP и AVIF. JPEG поддерживается только на входе. Для фотографий создаются AVIF и WebP; режим «Скриншот» также создаёт PNG без потерь. Для прозрачного PNG доступен отдельный режим оптимизации PNG. Качество AVIF и WebP выбирается перед оптимизацией." },
  { question: "Загружаются ли файлы на сервер?", answer: "Нет. Выбранные с компьютера изображения обрабатываются локально в вашем браузере." },
  { question: "Чем отличается режим «Фото» от «Скриншота»?", answer: "«Фото» подходит для фотографий. «Скриншот» помогает сохранить чёткость текста, тонких линий и элементов интерфейса." },
  { question: "Сколько файлов можно обработать за раз?", answer: "До десяти изображений размером до 40 МБ каждое. Одной кнопкой можно скачать один или несколько выбранных результатов отдельными файлами." },
];

export const HTML_EDITOR_FAQ: FaqItem[] = [
  { question: "Почему предпросмотр отличается от страницы сайта?", answer: "Проверьте, что загружены HTML, локальные стили и JavaScript блока, а также общие стили и скрипты сайта. Сохраняйте исходный порядок блоков и частей кода." },
  { question: "Чем «Добавить код к блоку» отличается от «Добавить блок»?", answer: "Первое действие добавляет ещё одну часть кода к тому же блоку. Второе создаёт отдельный блок страницы. Все загруженные блоки показываются в одном предпросмотре." },
  { question: "Почему не работает слайдер или меню?", answer: "Для интерактивных элементов нужен их JavaScript. Добавьте его к блоку или в общий JS сайта — в соответствии с тем, где он подключён на исходной странице." },
  { question: "Что делает замок у общих стилей и скриптов?", answer: "Закреплённые общие стили и скрипты сохраняются при замене композиции и продолжают участвовать в предпросмотре." },
  { question: "Когда можно скопировать изменённый блок?", answer: "Кнопка «Скопировать код блока» активируется после изменения содержимого. После успешного копирования она блокируется. Для повторного копирования нажмите замочек рядом с кнопкой. «Сбросить» возвращает исходные значения." },
];

const TILDA_IMAGE_TUTORIAL = {
  kind: "video",
  title: "Как загрузить изображение в Tilda и получить ссылку",
  source: "https://www.dropbox.com/scl/fi/1l880g8upujbpdx6j5b8v/tinymods-tilda-tutorial-1.mp4?rlkey=vsykztgnxtwohkseqs6571rkb&st=s4cbaskv&raw=1",
  poster: "/help/tilda-image-link-poster.webp",
  posterArtwork: "tilda-image-link",
  fallbackUrl: "https://www.dropbox.com/scl/fi/1l880g8upujbpdx6j5b8v/tinymods-tilda-tutorial-1.mp4?rlkey=vsykztgnxtwohkseqs6571rkb&st=s4cbaskv&dl=0",
} as const;

const HTML_EDITOR_TUTORIAL = {
  kind: "video",
  title: "Как работать с редактором HTML в сервисе TinyMods",
  source: "https://www.dropbox.com/scl/fi/2p9hkk7gyevqe6zxkx70d/tinymods-tilda-tutorial-2.mp4?rlkey=wl5g0lv29y3z0bm19v1821kz8&st=i9ontjbp&raw=1",
  poster: "/help/html-editor-tutorial-poster.svg",
  posterArtwork: "html-editor",
  fallbackUrl: "https://www.dropbox.com/scl/fi/2p9hkk7gyevqe6zxkx70d/tinymods-tilda-tutorial-2.mp4?rlkey=wl5g0lv29y3z0bm19v1821kz8&st=i9ontjbp&dl=0",
} as const;

const TILDA_SITE_STYLES_TUTORIAL = {
  kind: "video",
  title: "Где находятся общие стили для сайта в Tilda",
  source: "https://www.dropbox.com/scl/fi/dbp7ftsufycpxbb2zw4f7/tinymods-tilda-tutorial-3.mp4?rlkey=jewe650wwu2ed7qm8v7u4la4j&st=vl1yth9c&raw=1",
  poster: "/help/tilda-site-styles-tutorial-poster.svg",
  posterArtwork: "tilda-site-styles",
  fallbackUrl: "https://www.dropbox.com/scl/fi/dbp7ftsufycpxbb2zw4f7/tinymods-tilda-tutorial-3.mp4?rlkey=jewe650wwu2ed7qm8v7u4la4j&st=vl1yth9c&dl=0",
} as const;

// Only the prepared instruction Markdown subset is needed: headings, paragraphs,
// ordered/unordered lists and inline emphasis. Parsing runs on the server at build.
export function parseInstructionMarkdown(markdown: string): HelpBlock[] {
  const blocks: HelpBlock[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) blocks.push({ kind: "paragraph", text: paragraph.join(" ") }); paragraph = []; };
  for (const line of lines) {
    const text = line.trim();
    if (text === "<!-- tutorial:tilda-image-link -->") { flush(); blocks.push(TILDA_IMAGE_TUTORIAL); continue; }
    if (text === "<!-- tutorial:html-editor -->") { flush(); blocks.push(HTML_EDITOR_TUTORIAL); continue; }
    if (text === "<!-- tutorial:tilda-site-styles -->") { flush(); blocks.push(TILDA_SITE_STYLES_TUTORIAL); continue; }
    if (!text || /^#\s|^---$/.test(text)) { flush(); continue; }
    const heading = /^(#{2,3})\s+(.+)$/.exec(text);
    if (heading) { flush(); blocks.push({ kind: heading[1].length === 2 ? "heading" : "subheading", text: heading[2] }); continue; }
    const item = /^(?:(\d+)\.\s+|[-*]\s+)(.+)$/.exec(text);
    if (item) {
      flush();
      const ordered = Boolean(item[1]);
      const previous = blocks.at(-1);
      if (previous?.kind === "list" && previous.ordered === ordered) previous.items.push(item[2]);
      else blocks.push({ kind: "list", ordered, items: [item[2]] });
      continue;
    }
    paragraph.push(text);
  }
  flush();
  return blocks;
}

export async function loadServiceHelpContent(): Promise<ServiceHelpContent> {
  const [optimizer, editor] = await Promise.all([
    readFile(join(process.cwd(), "OPTIMA-IMAGE-OPTIMIZER-INSTRUCTION.md"), "utf8"),
    readFile(join(process.cwd(), "OPTIMA-HTML-EDITOR-INSTRUCTION.md"), "utf8"),
  ]);
  return {
    "image-optimizer": { instruction: parseInstructionMarkdown(optimizer), faq: IMAGE_OPTIMIZER_FAQ },
    "html-content-editor": { instruction: parseInstructionMarkdown(editor), faq: HTML_EDITOR_FAQ },
  };
}
