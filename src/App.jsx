import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, collection, doc, setDoc, deleteDoc, updateDoc, arrayUnion, arrayRemove, onSnapshot, query, orderBy, serverTimestamp, addDoc, getDocs, runTransaction } from 'firebase/firestore';
import { BookOpen, User, Users, Trash2, Edit2, Zap, Eye, EyeOff, RotateCw, Upload, Download, FileText, CheckCircle, MessageCircle, Send, CornerDownRight, ThumbsUp, X, Bell, ExternalLink, Music, Image as ImageIcon, Video, Info, Copy, Check, Trophy, Play, HelpCircle, ChevronUp, ChevronDown, ChevronLeft, ChevronRight, Folder, ArrowLeft } from 'lucide-react';

// ====================================================================
// Language Lesson + Quiz App (merged)
//  - Teacher writes a lesson in Burmese -> AI translates to Vietnamese + English
//  - Student picks Burmese / English / Vietnamese, reads, asks questions (Q&A)
//  - Student presses "Quiz" -> AI makes a 10-question quiz in the chosen language
//    (30 s timer, points for speed, leaderboard, fireworks + gift box)
//  - Students must enter their name before they can use the app
// ====================================================================

// Required Global Variables
const appId = import.meta.env.VITE_APP_ID || 'lesson-translator-app';
const firebaseConfig = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
};
const initialAuthToken = null;
const API_KEY = (import.meta.env.VITE_GEMINI_API_KEY || '').trim();
const GEMINI_HEADERS = { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY };
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent`;
const IMAGE_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent`;

// Firebase Services
let app, db, auth;

// The three languages of the app
const LANGS = {
    Burmese: { label: 'မြန်မာ', tfTrue: 'အမှန်', tfFalse: 'အမှား', prompt: 'Burmese (မြန်မာဘာသာ)' },
    English: { label: 'English', tfTrue: 'True', tfFalse: 'False', prompt: 'English' },
    Vietnamese: { label: 'Tiếng Việt', tfTrue: 'Đúng', tfFalse: 'Sai', prompt: 'Vietnamese (Tiếng Việt)' }
};

const lessonsCol = () => collection(db, 'artifacts', appId, 'public', 'data', 'lessons');
const scoresCol = () => collection(db, 'artifacts', appId, 'public', 'data', 'scores');
const announcementsCol = () => collection(db, 'artifacts', appId, 'public', 'data', 'announcements');
const coursesCol = () => collection(db, 'artifacts', appId, 'public', 'data', 'courses');
const courseRef = (id) => doc(db, 'artifacts', appId, 'public', 'data', 'courses', id);
const GENERAL = 'general';   // lessons without a course live here
const userQuizCol = (uid) => collection(db, 'artifacts', appId, 'users', uid, 'lesson_progress');

const safeGet = (k) => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } };
const safeSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } };
const millis = (t) => (t && typeof t.toMillis === 'function') ? t.toMillis() : (t instanceof Date ? t.getTime() : 0);

// --- API Helpers ---

const generateContent = async (prompt, systemInstruction, responseSchema) => {
    const payload = {
        contents: [{ parts: [{ text: prompt }] }],
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: responseSchema
            ? { responseMimeType: "application/json", responseSchema }
            : { responseMimeType: "application/json" }
    };

    let attempt = 0;
    while (attempt < 3) {
        try {
            const response = await fetch(API_URL, {
                method: 'POST',
                headers: GEMINI_HEADERS,
                body: JSON.stringify(payload)
            });
            if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            const result = await response.json();
            const text = result.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) return JSON.parse(text.replace(/^```json\s*|\s*```$/g, '').trim());
            throw new Error("No content");
        } catch (e) {
            attempt++;
            if (attempt === 3) throw e;
            await new Promise(r => setTimeout(r, 1000));
        }
    }
};

// Teacher pastes any text (any language) -> AI explains it fully in Burmese
const explainInBurmese = async (sourceText) => {
    const system = "You are an expert teacher who writes in clear, natural Burmese (Myanmar language, Unicode). " +
        "Explain the given text completely in Burmese so that a student can learn everything from it. " +
        "IMPORTANT: do not leave out ANY fact, name, number, date, term, example, step or detail from the source; explain every point, and if something is hard to understand, add a short clarification after it. " +
        "Keep the original order of the source. Write plain text only: separate paragraphs with a blank line, use '- ' for bullet lists. Do NOT output HTML tags or Markdown headings. " +
        "Pali/technical terms may be kept in their original form followed by the Burmese meaning. " +
        "Return JSON: {\"title\": a short Burmese title, \"content\": the full Burmese explanation}.";
    return await generateContent(sourceText, system, {
        type: "OBJECT",
        properties: { title: { type: "STRING" }, content: { type: "STRING" } },
        required: ["title", "content"]
    });
};

const translateLesson = async (title, content) => {
    const prompt = `Translate this Burmese lesson:\nTitle: "${title}"\nContent: "${content}"`;
    const sys = "Translate Burmese to Vietnamese and English. Translate the ENTIRE text faithfully and completely, sentence by sentence. Do NOT summarize, shorten, skip or condense anything. " +
        "The source may contain HTML tags (such as <h3>, <b>, <strong>, <i>, <em>, <br>, <p>, <ul>, <li>). Never output HTML tags in the translation; convert them to Markdown instead: " +
        "headings (<h3>) to '### Heading', <b>/<strong> to **bold**, <i>/<em> to *italics*, <li> to '- ' bullet lines, <br>/<p> to line breaks. " +
        "Preserve existing markdown formatting like **bold** and *italics*. Put **bold** on key terms, rule names, Pali terms and important points wherever the source emphasizes them or a reader would expect emphasis. " +
        "Keep paragraph breaks and lists readable. Respond JSON: { \"vietnamese\": string, \"english\": string, \"vietnameseTitle\": string, \"englishTitle\": string }";
    return generateContent(prompt, sys);
};

const translateQuestionToBurmese = async (text, sourceLang) => {
    const prompt = `Translate this ${sourceLang} question to Burmese: "${text}"`;
    const sys = "Translate to Burmese. Preserve markdown formatting. Respond JSON: { \"burmeseText\": string }";
    return generateContent(prompt, sys);
};

const translateReplyToTarget = async (burmeseText) => {
    const prompt = `Translate this Burmese reply to Vietnamese and English: "${burmeseText}"`;
    const sys = "Translate to VN and EN. Preserve markdown formatting. Respond JSON: { \"vietnamese\": string, \"english\": string }";
    return generateContent(prompt, sys);
};

// Text of a lesson in one of the three languages
const getLessonText = (lesson, lang) => {
    if (lang === 'Burmese') return { title: lesson.title, content: lesson.burmeseContent || '' };
    const t = lesson.translations;
    if (!t) return { title: lesson.title, content: '' };
    if (lang === 'Vietnamese') return { title: t.vietnameseTitle || lesson.title, content: t.vietnamese || '' };
    return { title: t.englishTitle || lesson.title, content: t.english || '' };
};

// 10-question quiz (MCQ / True-False) in the chosen language
const generateQuiz = async (title, content, lang) => {
    const info = LANGS[lang];
    const plain = String(content).replace(/https?:\/\/\S+/g, '').replace(/[*=]{2,}/g, '').replace(/<[^>]+>/g, ' ');
    const sys = `You are an expert educational AI. Based on the lesson below, write exactly 10 quiz questions (a mix of MCQ and TF) for students. ` +
        `All questions, options and answers MUST be strictly in ${info.prompt}, simple and clear. Use only facts that are in the lesson. ` +
        `Each MCQ has exactly 4 options and its answer must be EXACTLY one of the options. ` +
        `Each TF question's answer MUST be exactly '${info.tfTrue}' or '${info.tfFalse}'. Respond JSON.`;
    const schema = {
        type: "OBJECT",
        properties: {
            questions: {
                type: "ARRAY",
                items: {
                    type: "OBJECT",
                    properties: {
                        type: { type: "STRING", enum: ["MCQ", "TF"] },
                        question: { type: "STRING" },
                        answer: { type: "STRING" },
                        options: { type: "ARRAY", items: { type: "STRING" } }
                    },
                    required: ["type", "question", "answer"]
                }
            }
        },
        required: ["questions"]
    };
    const res = await generateContent(`Title: "${title}"\nContent: "${plain}"`, sys, schema);
    return cleanQuestions(res.questions, lang);
};

const cleanQuestions = (list, lang) => {
    const info = LANGS[lang];
    return (Array.isArray(list) ? list : []).map(q => {
        if (!q || !q.question || !q.answer) return null;
        if (q.type === 'TF') {
            const a = String(q.answer).trim().toLowerCase();
            const isTrue = [info.tfTrue.toLowerCase(), 'true', 'đúng', 'အမှန်'].includes(a);
            return { type: 'TF', question: q.question, answer: isTrue ? info.tfTrue : info.tfFalse };
        }
        let options = Array.isArray(q.options) ? q.options.filter(Boolean).map(String) : [];
        if (!options.some(o => o.trim().toLowerCase() === String(q.answer).trim().toLowerCase())) options = [...options.slice(0, 3), String(q.answer)];
        if (options.length < 2) return null;
        return { type: 'MCQ', question: q.question, answer: String(q.answer), options };
    }).filter(Boolean).slice(0, 10);
};

// Cover picture (small JPEG so it fits in Firestore)
const resizeImage = (base64Str) => new Promise((resolve) => {
    const img = new Image();
    img.src = base64Str;
    img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 512; canvas.height = 512;
        canvas.getContext('2d').drawImage(img, 0, 0, 512, 512);
        resolve(canvas.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => resolve(base64Str);
});

const generateLessonImage = async (promptText) => {
    const response = await fetch(IMAGE_URL, {
        method: 'POST',
        headers: GEMINI_HEADERS,
        body: JSON.stringify({ contents: [{ parts: [{ text: promptText }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } })
    });
    if (!response.ok) throw new Error(`Image HTTP ${response.status}`);
    const data = await response.json();
    const imgPart = data.candidates?.[0]?.content?.parts?.find(p => (p.inlineData || p.inline_data));
    const inline = imgPart?.inlineData || imgPart?.inline_data;
    const b64 = inline?.data;
    const mime = inline?.mimeType || inline?.mime_type || 'image/png';
    return b64 ? await resizeImage(`data:${mime};base64,${b64}`) : null;
};

// Fireworks (canvas-confetti is loaded the first time it is needed)
const loadConfetti = () => new Promise((resolve) => {
    if (window.confetti) return resolve(window.confetti);
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js';
    s.onload = () => resolve(window.confetti);
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
});

const fireworks = async () => {
    const confetti = await loadConfetti();
    if (!confetti) return;
    const duration = 3000, end = Date.now() + duration;
    const iv = setInterval(() => {
        const left = end - Date.now();
        if (left <= 0) return clearInterval(iv);
        confetti({ startVelocity: 30, spread: 360, ticks: 60, zIndex: 9999, particleCount: 50 * (left / duration), origin: { x: Math.random(), y: Math.random() - 0.2 } });
    }, 250);
};

// --- Helper: turn HTML written by the teacher into plain rich text for students ---
// <b>/<strong> -> **bold**, <i>/<em> -> *italic*, <mark> -> ==highlight==, headings -> bold line,
// <br>/<p>/<li> -> line breaks, every other tag is removed, so no HTML symbols are ever shown.
const htmlToRich = (input) => {
    if (!input) return '';
    let t = String(input).replace(/\r/g, '');
    if (!/<[a-z\/!][^>]*>|&[a-z#0-9]+;/i.test(t)) return t;   // nothing to convert
    const noTags = (x) => x.replace(/<[^>]+>/g, '');
    const wrapLines = (mark, inner) => noTags(inner).split('\n').map(line => line.trim() ? mark + line.trim() + mark : line).join('\n');
    t = t.replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, (m, inner) => {
        const x = noTags(inner).replace(/\s+/g, ' ').trim();
        return x ? '\n**' + x + '**\n' : '\n';
    });
    t = t.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, (m, inner) => wrapLines('**', inner));
    t = t.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, (m, inner) => wrapLines('*', inner));
    t = t.replace(/<mark\b[^>]*>([\s\S]*?)<\/mark>/gi, (m, inner) => wrapLines('==', inner));
    t = t.replace(/<br\s*\/?>/gi, '\n')
         .replace(/<\/(?:p|div|ul|ol|tr|blockquote)>/gi, '\n')
         .replace(/<li\b[^>]*>/gi, '- ')
         .replace(/<\/li>/gi, '\n');
    t = noTags(t);
    t = t.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
         .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(Number(n)); } catch (e) { return m; } })
         .replace(/&amp;/gi, '&');
    return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

// --- Helper: RichContentRenderer ---
const RichContentRenderer = ({ text }) => {
    if (!text) return null;

    const parseFormatting = (str) => {
        const parts = str.split(/(\*\*.*?\*\*|\*.*?\*|==.*?==)/g);

        return parts.map((part, index) => {
            if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
                // Added inline styles for copying format reliably to Google Docs
                return <strong key={index} className="font-bold text-yellow-300 drop-shadow-sm" style={{ fontWeight: 'bold' }}>{part.slice(2, -2)}</strong>;
            }
            if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
                // Added inline styles
                return <em key={index} className="italic text-teal-300" style={{ fontStyle: 'italic' }}>{part.slice(1, -1)}</em>;
            }
            if (part.startsWith('==') && part.endsWith('==') && part.length > 4) {
                 // Used <mark> tag and inline styles for highlighting
                 return <mark key={index} className="bg-yellow-600/40 text-yellow-100 px-1 rounded border-b border-yellow-500 mx-0.5" style={{ backgroundColor: '#ca8a04', color: '#ffffff' }}>{part.slice(2, -2)}</mark>;
            }
            return part;
        });
    };

    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const segments = text.split(urlRegex);

    return (
        <span className="rich-content break-words">
            {segments.map((part, i) => {
                if (part.match(urlRegex)) {
                    const url = part;

                    // 1. YouTube
                    const ytMatch = url.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/);
                    if (ytMatch) {
                        const videoId = ytMatch[1];
                        return (
                            <div key={i} className="my-3 block w-full max-w-lg aspect-video rounded-xl overflow-hidden bg-black shadow-lg border border-gray-700 mx-auto sm:mx-0">
                                <iframe
                                    src={`https://www.youtube.com/embed/${videoId}`}
                                    title="YouTube video player"
                                    frameBorder="0"
                                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                                    allowFullScreen
                                    className="w-full h-full"
                                ></iframe>
                            </div>
                        );
                    }

                    // 2. Images
                    if (url.match(/\.(jpeg|jpg|gif|png|webp|bmp|svg)($|\?)/i)) {
                        return (
                            <div key={i} className="my-3 block">
                                <img
                                    src={url}
                                    alt="User content"
                                    className="max-w-full h-auto max-h-96 rounded-lg shadow-lg border border-gray-700"
                                    loading="lazy"
                                    onError={(e) => {e.target.style.display='none'}}
                                />
                            </div>
                        );
                    }

                    // 3. Audio
                    if (url.match(/\.(mp3|wav|ogg|m4a|aac)($|\?)/i)) {
                        return (
                            <div key={i} className="my-3 flex items-center bg-gray-800 p-3 rounded-xl border border-gray-600 shadow-md max-w-md">
                                <div className="bg-purple-600 p-2.5 rounded-full mr-3 shrink-0">
                                    <Music className="w-5 h-5 text-white" />
                                </div>
                                <audio controls src={url} className="w-full h-8 outline-none" />
                            </div>
                        );
                    }

                    // 4. Generic Link
                    return (
                        <a
                            key={i}
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-400 hover:text-blue-300 hover:underline inline-flex items-center gap-1 mx-1 font-medium transition-colors"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <ExternalLink className="w-3 h-3" />
                            {url.length > 30 ? url.substring(0, 27) + '...' : url}
                        </a>
                    );
                } else {
                    return <span key={i}>{parseFormatting(part)}</span>;
                }
            })}
        </span>
    );
};

// --- Sub-Components ---

const InteractiveLessonRenderer = ({ content, comparisonContent, isInteractive, comparisonLabel }) => {
    const [flippedIndices, setFlippedIndices] = useState(new Set());

    useEffect(() => {
        setFlippedIndices(new Set());
    }, [content, comparisonContent]);

    if (!isInteractive || !comparisonContent) {
         return <RichContentRenderer text={content} />;
    }

    const lines = content.split('\n');
    const comparisonLines = comparisonContent.split('\n');

    const toggleLine = (index) => {
        const newSet = new Set(flippedIndices);
        if (newSet.has(index)) {
            newSet.delete(index);
        } else {
            newSet.add(index);
        }
        setFlippedIndices(newSet);
    };

    return (
        <div className="flex flex-col space-y-1">
            {lines.map((line, index) => {
                if (!line.trim()) return <br key={index} />;

                const isFlipped = flippedIndices.has(index);
                const textToShow = isFlipped ? (comparisonLines[index] !== undefined ? comparisonLines[index] : line) : line;

                return (
                    <div
                        key={index}
                        onClick={() => toggleLine(index)}
                        className={`cursor-pointer p-1 rounded transition-all duration-200 ${
                            isFlipped
                                ? 'bg-blue-900/40 text-blue-200 border-l-4 border-blue-400 pl-3'
                                : 'hover:bg-white/5 border-l-4 border-transparent pl-3'
                        }`}
                        title={`Click to toggle ${comparisonLabel || 'translation'}`}
                    >
                        <RichContentRenderer text={textToShow} />
                        {isFlipped && <span className="ml-2 text-[10px] text-blue-400 uppercase tracking-wider font-bold">{comparisonLabel || '(Original)'}</span>}
                    </div>
                );
            })}
            <div className="text-[10px] text-gray-500 mt-2 text-right italic" style={{ fontStyle: 'italic', color: '#6b7280' }}>
                Tip: Tap sentences to see {comparisonLabel ? comparisonLabel.replace(/[()]/g, '') : 'translation'}
            </div>
        </div>
    );
};

const FormattingHelp = () => (
    <div className="text-xs text-gray-400 flex flex-wrap gap-3 mt-1 px-1">
        <span className="flex items-center"><strong className="text-gray-300 mr-1">**Bold**</strong> = <span className="font-bold text-gray-500 ml-1">Bold</span></span>
        <span className="flex items-center"><em className="text-gray-300 mr-1">*Italic*</em> = <span className="italic text-gray-500 ml-1">Italic</span></span>
        <span className="flex items-center"><span className="text-gray-300 mr-1">==High==</span> = <span className="bg-gray-700 px-1 rounded ml-1">Highlight</span></span>
        <span className="flex items-center"><ImageIcon className="w-3 h-3 mr-1"/> <Video className="w-3 h-3 mr-1"/> Link Paste = Auto Show</span>
    </div>
);

// --- Leaderboard (teacher + students) ---
const Leaderboard = ({ scores, userId }) => {
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
    return (
        <div className="bg-gray-800 p-5 rounded-xl shadow-xl border border-yellow-600/40">
            <h3 className="text-lg font-bold text-yellow-300 mb-3 flex items-center"><Trophy className="w-5 h-5 mr-2" /> Leaderboard</h3>
            {scores.length === 0 ? (
                <p className="text-gray-500 text-sm">No students have scored yet.</p>
            ) : (
                <ul className="divide-y divide-gray-700">
                    {scores.map((s, i) => {
                        const online = millis(s.lastActive) && (now - millis(s.lastActive) < 3 * 60000);
                        return (
                            <li key={s.id} className={`py-2 flex justify-between items-center ${s.id === userId ? 'text-yellow-200' : 'text-gray-200'}`}>
                                <div className="flex items-center min-w-0">
                                    <span className="font-bold mr-2">{i + 1}.</span>
                                    <span className="truncate">{s.studentName}</span>
                                    {online && <span className="ml-2 w-2.5 h-2.5 bg-green-500 rounded-full animate-pulse shrink-0" title="Online"></span>}
                                    <span className="ml-2 text-xs text-gray-400 shrink-0">{s.completedCount || 0} quiz</span>
                                </div>
                                <span className="bg-yellow-600/30 text-yellow-200 py-0.5 px-3 rounded-full text-sm font-bold ml-2">{s.score || 0}</span>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
};

// --- Student name gate ---
const NameGate = ({ initialName, onJoin }) => {
    const [name, setName] = useState(initialName || '');
    return (
        <div className="bg-gray-800 p-8 rounded-2xl shadow-2xl border border-gray-700 max-w-md mx-auto text-center">
            <h2 className="text-2xl font-bold text-pink-300 mb-2">Student Login</h2>
            <p className="text-gray-400 text-sm mb-5">Please write your name to join.</p>
            <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) onJoin(name.trim()); }}>
                <input
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="Your name"
                    maxLength={40}
                    className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white mb-4 focus:border-pink-500 focus:outline-none"
                    autoFocus
                />
                <button type="submit" disabled={!name.trim()} className="w-full bg-pink-600 hover:bg-pink-700 disabled:bg-gray-600 text-white font-bold p-3 rounded-lg shadow-lg transition">Join</button>
            </form>
        </div>
    );
};

// --- Quiz screen: 10 questions, 30 s each ---
const QuizScreen = ({ lesson, lang, questions, userName, isPreview, onCancel, onFinish }) => {
    const info = LANGS[lang];
    const [idx, setIdx] = useState(0);
    const [timeLeft, setTimeLeft] = useState(30);
    const [locked, setLocked] = useState(false);
    const [picked, setPicked] = useState(null);
    const [gained, setGained] = useState(0);
    const scoreRef = useRef(0);
    const timers = useRef([]);
    const q = questions[idx];
    const title = getLessonText(lesson, lang).title;

    useEffect(() => () => timers.current.forEach(clearTimeout), []);

    useEffect(() => { setTimeLeft(30); setLocked(false); setPicked(null); setGained(0); }, [idx]);

    const isRight = (value) => {
        const a = String(value ?? '').trim().toLowerCase();
        const c = String(q.answer ?? '').trim().toLowerCase();
        if (q.type === 'TF') return (a === info.tfTrue.toLowerCase()) === (c === info.tfTrue.toLowerCase()) && a !== '';
        return a === c;
    };

    const answer = (value) => {
        if (locked) return;
        setLocked(true);
        setPicked(value);
        const right = isRight(value);
        const points = right ? 50 + Math.round(timeLeft * 2.5) : 0;
        scoreRef.current += points;
        setGained(points);
        timers.current.push(setTimeout(() => {
            if (idx + 1 >= questions.length) onFinish(scoreRef.current);
            else setIdx(idx + 1);
        }, 2000));
    };

    useEffect(() => {
        if (locked) return;
        if (timeLeft <= 0) { answer(null); return; }
        const t = setTimeout(() => setTimeLeft(v => v - 1), 1000);
        return () => clearTimeout(t);
    }, [timeLeft, locked, idx]);

    const colors = [
        'bg-rose-900/40 border-rose-400 hover:bg-rose-800/60',
        'bg-cyan-900/40 border-cyan-400 hover:bg-cyan-800/60',
        'bg-emerald-900/40 border-emerald-400 hover:bg-emerald-800/60',
        'bg-amber-900/40 border-amber-400 hover:bg-amber-800/60'
    ];
    const options = q.type === 'TF' ? [info.tfTrue, info.tfFalse] : q.options;
    const correctNow = locked && isRight(picked);

    return (
        <div className="max-w-3xl mx-auto">
            <button onClick={onCancel} className="text-indigo-300 hover:text-indigo-100 font-semibold mb-4 flex items-center">&larr; Go Back</button>
            <div className="bg-pink-900/40 border border-pink-500/40 text-center p-5 rounded-2xl mb-6">
                <h2 className="text-2xl font-extrabold text-pink-200">{title}</h2>
                <p className="text-indigo-200 font-semibold mt-1">{isPreview ? 'Teacher preview (score is not saved)' : `Student: ${userName}`} · {info.label}</p>
            </div>
            <div className="bg-gray-800 p-6 rounded-2xl shadow-xl border-t-4 border-indigo-500">
                <div className="flex justify-between items-center mb-6 border-b border-gray-700 pb-4">
                    <span className="text-lg font-bold text-gray-200">Question {idx + 1} / {questions.length}</span>
                    <div className="flex items-center space-x-2 bg-pink-900/40 px-4 py-2 rounded-full">
                        <span className="text-xl">⏱️</span>
                        <span className={`text-2xl font-bold ${timeLeft <= 5 ? 'text-red-400' : 'text-pink-300'}`}>{timeLeft}</span>
                    </div>
                </div>
                {lesson.imageUrl && <div className="mb-6 flex justify-center"><img src={lesson.imageUrl} alt="Lesson" className="max-h-56 rounded-xl shadow-md border-4 border-pink-300/40 object-cover" /></div>}
                <p className="font-bold text-2xl mb-8 text-indigo-100 leading-relaxed text-center">{q.question}</p>
                <div className={q.type === 'TF' ? 'grid grid-cols-1 sm:grid-cols-2 gap-4' : 'grid grid-cols-1 sm:grid-cols-2 gap-4'}>
                    {options.map((opt, i) => {
                        const isPicked = locked && picked === opt;
                        const isAns = locked && String(opt).trim().toLowerCase() === String(q.answer).trim().toLowerCase();
                        let cls = q.type === 'TF'
                            ? (i === 0 ? 'bg-green-900/40 border-green-400 hover:bg-green-800/60' : 'bg-red-900/40 border-red-400 hover:bg-red-800/60')
                            : colors[i % colors.length];
                        if (locked) cls = isAns ? 'bg-green-700/70 border-green-300' : (isPicked ? 'bg-red-800/70 border-red-300' : 'bg-gray-700/60 border-gray-600 opacity-60');
                        return (
                            <button
                                key={i}
                                disabled={locked}
                                onClick={() => answer(opt)}
                                className={`p-5 border-2 rounded-xl transition-all shadow-sm text-center min-h-[80px] text-white ${cls} ${locked ? '' : 'hover:scale-[1.03]'}`}
                            >
                                <span className="text-xl font-bold">{opt}</span>
                            </button>
                        );
                    })}
                </div>
                <div className="mt-6 h-12 flex items-center justify-center text-xl font-bold">
                    {locked && (correctNow
                        ? <span className="text-green-300 bg-green-900/50 px-4 py-2 rounded-full">✅ Correct! +{gained}</span>
                        : <span className="text-red-200 bg-red-900/50 px-4 py-2 rounded-full">❌ {picked === null ? 'Time is up. ' : ''}Correct answer: {q.answer}</span>)}
                </div>
            </div>
        </div>
    );
};

const TeacherLessonItem = ({ lesson, onEdit, onTranslate, onDelete, onMakeQuiz, onMakeImage, onPreviewQuiz, isLoading, userId, showMessage }) => {
    const [showQA, setShowQA] = useState(false);
    const [showContent, setShowContent] = useState(false);
    const [unansweredCount, setUnansweredCount] = useState(0);

    useEffect(() => {
        if (!db) return;
        const qRef = collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lesson.id, 'questions');
        const unsubscribe = onSnapshot(qRef, (snap) => {
            const unanswered = snap.docs.filter(d => !d.data().reply).length;
            setUnansweredCount(unanswered);
        });
        return () => unsubscribe();
    }, [lesson.id]);

    return (
        <div className="p-4 bg-gray-800 rounded-lg shadow-lg flex flex-col space-y-3 border border-gray-700">
            <div className="flex justify-between items-start">
                <div className="flex-1 pr-4">
                    <div className="flex items-center gap-2">
                         {lesson.imageUrl && <img src={lesson.imageUrl} alt="Cover" className="w-12 h-12 object-cover rounded-lg" />}
                         <p className="text-lg font-bold text-teal-300">{lesson.title}</p>
                         {unansweredCount > 0 && (
                             <span className="flex items-center justify-center bg-red-500 text-white text-xs font-bold px-2 py-0.5 rounded-full animate-pulse">
                                 {unansweredCount} New Qs
                             </span>
                         )}
                    </div>

                    {showContent && (
                        <div className="mt-3 mb-3 p-3 bg-gray-900 rounded border border-gray-600 text-gray-200 font-burmese whitespace-pre-wrap text-sm leading-relaxed shadow-inner">
                            <RichContentRenderer text={lesson.burmeseContent} />
                        </div>
                    )}

                    <div className="flex flex-wrap items-center mt-2 gap-x-4 gap-y-1 text-xs">
                        {lesson.translations && (
                            <span className="text-green-400 flex items-center">
                                <Zap className="w-3 h-3 mr-1" /> Translated
                            </span>
                        )}
                        <span className="text-blue-300 flex items-center">
                            <CheckCircle className="w-3 h-3 mr-1" />
                            Read: {lesson.completedBy ? lesson.completedBy.length : 0}
                        </span>
                        <span className="text-yellow-300 flex items-center gap-2">
                            <HelpCircle className="w-3 h-3" /> Quiz:
                            {Object.keys(LANGS).map(l => (
                                <span key={l} className={lesson.quizzes?.[l]?.length ? 'text-green-400' : 'text-gray-500'} title={l}>
                                    {LANGS[l].label}{lesson.quizzes?.[l]?.length ? ' ✓' : ' –'}
                                </span>
                            ))}
                        </span>
                    </div>
                </div>
                <div className="flex flex-wrap justify-end gap-2 flex-shrink-0 max-w-[11rem]">
                    <button
                        onClick={() => setShowContent(!showContent)}
                        className={`p-2 rounded hover:bg-gray-600 transition ${showContent ? 'bg-gray-600' : 'bg-gray-700'}`}
                        title={showContent ? "Hide Content" : "Show Content"}
                    >
                        {showContent ? <EyeOff className="w-4 h-4 text-white" /> : <Eye className="w-4 h-4 text-white" />}
                    </button>
                    <button onClick={() => onTranslate(lesson)} className="p-2 bg-blue-600 rounded hover:bg-blue-700 transition" title="Translate this lesson + the next 5 below it (also makes cover pictures)" disabled={isLoading}><Zap className="w-4 h-4 text-white" /></button>
                    <button onClick={() => onMakeQuiz(lesson)} className="p-2 bg-pink-600 rounded hover:bg-pink-700 transition" title="Make the quizzes in all three languages now (otherwise made when the first student presses Quiz)" disabled={isLoading}><HelpCircle className="w-4 h-4 text-white" /></button>
                    <button onClick={() => onMakeImage(lesson)} className="p-2 bg-indigo-600 rounded hover:bg-indigo-700 transition" title="Make cover picture again" disabled={isLoading}><ImageIcon className="w-4 h-4 text-white" /></button>
                    <button onClick={() => onEdit(lesson)} className="p-2 bg-yellow-600 rounded hover:bg-yellow-700 transition" title="Edit" disabled={isLoading}><Edit2 className="w-4 h-4 text-white" /></button>
                    <button onClick={() => onDelete(lesson)} className="p-2 bg-red-600 rounded hover:bg-red-700 transition" title="Delete lesson" disabled={isLoading}><Trash2 className="w-4 h-4 text-white" /></button>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <button onClick={() => setShowQA(!showQA)} className={`text-sm flex items-center self-start px-3 py-1 rounded transition ${unansweredCount > 0 ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30' : 'text-gray-400 hover:text-white'}`}>
                    <MessageCircle className="w-4 h-4 mr-1" />
                    {showQA ? 'Hide' : 'Show'} Q&A
                    {unansweredCount > 0 && <span className="ml-1 font-bold">({unansweredCount})</span>}
                </button>
                {Object.keys(LANGS).filter(l => lesson.quizzes?.[l]?.length).map(l => (
                    <button key={l} onClick={() => onPreviewQuiz(lesson, l)} className="text-xs flex items-center px-2 py-1 rounded bg-gray-700 text-gray-200 hover:bg-gray-600" title="Try the quiz (score is not saved)">
                        <Play className="w-3 h-3 mr-1" /> {LANGS[l].label}
                    </button>
                ))}
            </div>

            {showQA && <QAList lessonId={lesson.id} isTeacher={true} isLoading={isLoading} userId={userId} showMessage={showMessage} />}
        </div>
    );
};

const HiddenLessonItem = ({ lesson, onToggleHide, translationTarget }) => {
    let displayTitle = getLessonText(lesson, translationTarget).title;
    if (!displayTitle) displayTitle = lesson.title;

    return (
        <div className="flex justify-between items-center bg-gray-800/80 p-4 rounded-xl border border-dashed border-gray-600 shadow-sm mb-6 opacity-80 hover:opacity-100 transition-all">
            <div className="flex items-center space-x-3">
                <div className="p-2 bg-gray-700/50 rounded-lg">
                    <EyeOff className="w-4 h-4 text-gray-400" />
                </div>
                <span className="text-gray-300 font-medium">{displayTitle}</span>
                <span className="text-[10px] uppercase tracking-wider bg-gray-700 text-gray-400 px-2 py-0.5 rounded-full font-bold">Hidden</span>
            </div>
            <button onClick={() => onToggleHide(lesson.id, true)} className="text-gray-200 text-sm font-bold hover:text-white px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600 transition flex items-center shadow-sm">
                <Eye className="w-4 h-4 mr-2"/> Unhide
            </button>
        </div>
    );
};

const StudentLessonItem = ({ lesson, progress, quizDone, quizBusy, translationTarget, onStartQuiz, onToggleHide, onMarkComplete, isLoading, userId, userName, showMessage }) => {
    const [showQA, setShowQA] = useState(false);
    const [hasNewReply, setHasNewReply] = useState(false);
    const contentRef = useRef(null);
    const [copied, setCopied] = useState(false);

    const text = getLessonText(lesson, translationTarget);
    const isTranslated = translationTarget === 'Burmese' ? true : !!text.content;
    const title = htmlToRich(isTranslated ? text.title : lesson.title).replace(/\*+/g, '');

    let contentToShow = "Translation pending...";
    let comparisonContent = null;
    let comparisonLabel = "(English)";
    let isInteractive = false;

    if (isTranslated) {
        contentToShow = htmlToRich(text.content);
        if (translationTarget === 'Vietnamese') {
            comparisonContent = htmlToRich(lesson.translations?.english);
            comparisonLabel = "(English)";
            isInteractive = true;
        }
    } else {
        contentToShow = lesson.title + "\n(Translation pending...)";
    }

    const isCompleted = lesson.completedBy && lesson.completedBy.includes(userId);

    useEffect(() => {
        if (!db || !userId) return;
        const qRef = collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lesson.id, 'questions');
        const unsubscribe = onSnapshot(qRef, (snap) => {
            const hasUnreadReplies = snap.docs.some(d => {
                const data = d.data();
                const isMyQuestion = data.studentId === userId;
                const hasReply = !!data.reply;
                const hasLiked = data.reply?.likes && data.reply.likes.includes(userId);
                return isMyQuestion && hasReply && !hasLiked;
            });
            setHasNewReply(hasUnreadReplies);
        });
        return () => unsubscribe();
    }, [lesson.id, userId]);

    const handleCopy = () => {
        if (!contentRef.current) return;

        // Create a temporary container to strip dark theme styles
        const tempDiv = document.createElement('div');
        tempDiv.style.position = 'absolute';
        tempDiv.style.left = '-9999px';
        tempDiv.style.backgroundColor = '#ffffff'; // Force white background
        tempDiv.style.color = '#000000'; // Force black text
        tempDiv.style.whiteSpace = 'pre-wrap';

        // Clone the content
        const clonedNode = contentRef.current.cloneNode(true);

        // Clean up styles for Google Docs (light theme format)
        const allElements = clonedNode.querySelectorAll('*');
        allElements.forEach(el => {
            if (el.tagName === 'MARK') {
                el.style.backgroundColor = '#ffff00'; // Standard yellow highlight
                el.style.color = '#000000'; // Black text inside highlight
            } else if (el.tagName === 'A') {
                el.style.color = '#1155cc'; // Standard blue for links
                el.style.backgroundColor = 'transparent';
                el.style.textDecoration = 'underline';
            } else {
                el.style.color = '#000000'; // Standard black text
                el.style.backgroundColor = 'transparent';
            }
        });

        tempDiv.appendChild(clonedNode);
        document.body.appendChild(tempDiv);

        const range = document.createRange();
        range.selectNodeContents(tempDiv);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);

        try {
            document.execCommand('copy');
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
            showMessage("Copied to clipboard (Clean Format)!");
        } catch (err) {
            console.error('Failed to copy', err);
            showMessage("Failed to copy content.");
        }

        selection.removeAllRanges();
        document.body.removeChild(tempDiv);
    };

    return (
        <div className={`bg-gray-700 rounded-xl shadow-xl overflow-hidden border-t-4 ${quizDone ? 'border-green-500' : 'border-purple-500'} mb-6 transition hover:shadow-2xl`}>
            <div className="p-5">
                <div className="flex justify-between items-start mb-2 gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        {lesson.imageUrl && <img src={lesson.imageUrl} alt="Cover" className="w-16 h-16 object-cover rounded-lg shadow shrink-0" />}
                        <h3 className="text-2xl font-bold text-purple-300">{title}</h3>
                    </div>
                    <div className="flex space-x-2 items-center shrink-0">
                        {isCompleted && <CheckCircle className="w-6 h-6 text-green-500" title="Completed" />}
                        {isTranslated && (
                            <button
                                onClick={handleCopy}
                                className="p-2 bg-gray-800 hover:bg-gray-600 rounded text-gray-200 transition flex items-center shadow border border-gray-600"
                                title="Copy Content"
                            >
                                {copied ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
                            </button>
                        )}
                    </div>
                </div>

                <div className="mt-4 pt-4 border-t border-gray-600">
                    <div ref={contentRef} className="copy-container">
                        {isTranslated ? (
                            <div className={`text-lg text-yellow-300 whitespace-pre-wrap leading-relaxed ${translationTarget === 'Burmese' ? 'font-burmese' : ''}`}>
                                <InteractiveLessonRenderer
                                    content={contentToShow}
                                    comparisonContent={comparisonContent}
                                    isInteractive={isInteractive}
                                    comparisonLabel={comparisonLabel}
                                />
                            </div>
                        ) : (
                            <p className="text-gray-400 italic">
                                <RichContentRenderer text={contentToShow} />
                            </p>
                        )}
                    </div>
                </div>

                <div className="mt-4 flex flex-wrap gap-2 items-center">
                     {!isCompleted && (
                        <button
                            onClick={() => onMarkComplete(lesson.id)}
                            className="px-3 py-1 bg-green-600 text-white text-sm rounded hover:bg-green-700 flex items-center transition"
                            disabled={isLoading}
                        >
                            <CheckCircle className="w-4 h-4 mr-1" /> Mark as Read
                        </button>
                    )}
                    <button onClick={() => setShowQA(!showQA)} className="relative px-3 py-1 bg-indigo-600 text-white text-sm rounded hover:bg-indigo-700 flex items-center transition">
                        <MessageCircle className="w-4 h-4 mr-1" /> Q&A
                        {hasNewReply && <span className="absolute -top-1 -right-1 flex h-3 w-3">
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
                            <span className="relative inline-flex rounded-full h-3 w-3 bg-red-500"></span>
                        </span>}
                    </button>
                    {quizDone ? (
                        <span className="px-3 py-1 bg-gray-800 text-green-300 text-sm rounded flex items-center border border-green-600/60">
                            <Trophy className="w-4 h-4 mr-1" /> Quiz done · Score {quizDone.score ?? 0}
                        </span>
                    ) : (
                        <button
                            onClick={() => onStartQuiz(lesson, translationTarget)}
                            disabled={quizBusy || isLoading || !isTranslated}
                            className="px-3 py-1 bg-pink-600 text-white text-sm rounded hover:bg-pink-700 disabled:bg-gray-500 flex items-center transition font-semibold"
                            title={`Quiz in ${LANGS[translationTarget].label}`}
                        >
                            {quizBusy ? <RotateCw className="w-4 h-4 mr-1 animate-spin" /> : <HelpCircle className="w-4 h-4 mr-1" />}
                            {quizBusy ? 'Making quiz...' : `Quiz (${LANGS[translationTarget].label})`}
                        </button>
                    )}
                </div>

                {showQA && (
                    <div className="mt-4 bg-gray-800 p-4 rounded text-sm shadow-inner">
                        <QAList lessonId={lesson.id} isTeacher={false} isLoading={isLoading} userId={userId} userName={userName} translationTarget={translationTarget} showMessage={showMessage} />
                    </div>
                )}
            </div>

            <div className="bg-gray-600 p-3 flex justify-end">
                <button onClick={() => onToggleHide(lesson.id, progress?.isHidden)} className="flex items-center px-3 py-1 bg-red-500 text-white rounded hover:bg-red-600 text-xs transition">
                    <EyeOff className="w-3 h-3 mr-1" /> Hide Lesson
                </button>
            </div>
        </div>
    );
};

const QAList = ({ lessonId, isTeacher, isLoading, userId, userName, translationTarget, showMessage }) => {
    const [questions, setQuestions] = useState([]);
    const [newQuestion, setNewQuestion] = useState('');
    const [replyText, setReplyText] = useState('');
    const [replyingTo, setReplyingTo] = useState(null);
    const [editingQuestionId, setEditingQuestionId] = useState(null);
    const [editingText, setEditingText] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useEffect(() => {
        if (!db) return;
        const qRef = collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions');
        const q = query(qRef, orderBy('timestamp', 'asc'));
        return onSnapshot(q, (snap) => {
            setQuestions(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        });
    }, [lessonId]);

    // A Burmese question needs no translation
    const toBurmese = async (text) => {
        if (translationTarget === 'Burmese') return { burmeseText: text };
        return translateQuestionToBurmese(text, translationTarget || "mixed");
    };

    const handleAsk = async () => {
        if (!newQuestion.trim() || isSubmitting) return;
        setIsSubmitting(true);
        try {
            const translated = await toBurmese(newQuestion);
            await addDoc(collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions'), {
                studentId: userId,
                studentName: userName || '',
                originalText: newQuestion,
                burmeseText: translated.burmeseText,
                timestamp: serverTimestamp(),
                replies: []
            });
            setNewQuestion('');
        } catch (e) {
            console.error(e);
            showMessage("Error sending question.");
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleReply = async (questionId) => {
        if (!replyText.trim() || isSubmitting) return;
        setIsSubmitting(true);
        try {
            const translated = await translateReplyToTarget(replyText);
            const qDoc = doc(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions', questionId);
            await updateDoc(qDoc, {
                reply: {
                    burmese: replyText,
                    vietnamese: translated.vietnamese,
                    english: translated.english,
                    timestamp: new Date(),
                    likes: []
                }
            });
            setReplyText('');
            setReplyingTo(null);
        } catch (e) {
            console.error(e);
            showMessage("Error sending reply.");
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleUpdateQuestion = async (qId, newText, isBurmeseUpdate = false) => {
         if (!newText.trim() || isSubmitting) return;
         setIsSubmitting(true);
         try {
             const qDoc = doc(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions', qId);
             if (isBurmeseUpdate) {
                 const translated = await translateReplyToTarget(newText);
                 await updateDoc(qDoc, {
                    "reply.burmese": newText,
                    "reply.vietnamese": translated.vietnamese,
                    "reply.english": translated.english
                 });
             } else {
                 const translated = await toBurmese(newText);
                 await updateDoc(qDoc, {
                     originalText: newText,
                     burmeseText: translated.burmeseText
                 });
             }
             setEditingQuestionId(null);
             setEditingText('');
         } catch(e) {
             console.error(e);
             showMessage("Error updating.");
         } finally {
             setIsSubmitting(false);
         }
    };

    const handleLike = async (qId, currentLikes = []) => {
        if (!userId) return;
        const qDoc = doc(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions', qId);
        if (currentLikes.includes(userId)) {
             await updateDoc(qDoc, { "reply.likes": arrayRemove(userId) });
        } else {
             await updateDoc(qDoc, { "reply.likes": arrayUnion(userId) });
        }
    };

    const replyFor = (reply) => translationTarget === 'Vietnamese' ? reply.vietnamese : (translationTarget === 'Burmese' ? reply.burmese : reply.english);

    return (
        <div className="space-y-4 mt-2">
            {questions.map(q => (
                <div key={q.id} className={`p-3 rounded border ${q.reply && !isTeacher ? 'border-green-500/50 bg-gray-800' : 'border-gray-600 bg-gray-800'}`}>

                    <div className="mb-3">
                        <div className="flex justify-between items-start">
                            <p className="text-xs text-gray-500 mb-1">Student Question{isTeacher && q.studentName ? ` — ${q.studentName}` : ':'}</p>
                            <div className="flex space-x-2">
                                {!isTeacher && q.studentId === userId && editingQuestionId !== q.id && (
                                    <button onClick={() => { setEditingQuestionId(q.id); setEditingText(q.originalText); }} className="text-gray-400 hover:text-white"><Edit2 className="w-3 h-3"/></button>
                                )}
                            </div>
                        </div>

                        {editingQuestionId === q.id && !isTeacher ? (
                            <div className="flex gap-2">
                                <input className="flex-1 bg-gray-900 text-white text-sm p-1 rounded" value={editingText} onChange={e => setEditingText(e.target.value)} disabled={isSubmitting}/>
                                <button onClick={() => handleUpdateQuestion(q.id, editingText)} className="text-green-400" disabled={isSubmitting}><CheckCircle className="w-4 h-4"/></button>
                                <button onClick={() => setEditingQuestionId(null)} className="text-gray-400"><X className="w-4 h-4"/></button>
                            </div>
                        ) : (
                            isTeacher ? (
                                <div className="text-teal-300">
                                    <RichContentRenderer text={q.burmeseText} />
                                    <span className="text-gray-500 text-xs italic ml-2 block sm:inline">
                                        (<RichContentRenderer text={q.originalText} />)
                                    </span>
                                </div>
                            ) : (
                                <div className="text-purple-300">
                                    <RichContentRenderer text={q.originalText} />
                                </div>
                            )
                        )}
                    </div>

                    {q.reply ? (
                        <div className="ml-4 pl-3 border-l-2 border-green-500">
                             <div className="flex justify-between items-start">
                                 <p className="text-xs text-gray-500 mb-1">Teacher Reply:</p>
                                 {isTeacher && editingQuestionId !== `reply-${q.id}` && (
                                     <button onClick={() => { setEditingQuestionId(`reply-${q.id}`); setEditingText(q.reply.burmese); }} className="text-gray-400 hover:text-white"><Edit2 className="w-3 h-3"/></button>
                                 )}
                             </div>

                             {isTeacher && editingQuestionId === `reply-${q.id}` ? (
                                <div className="flex gap-2 mt-1">
                                    <input className="flex-1 bg-gray-900 text-white text-sm p-1 rounded" value={editingText} onChange={e => setEditingText(e.target.value)} disabled={isSubmitting}/>
                                    <button onClick={() => handleUpdateQuestion(q.id, editingText, true)} className="text-green-400" disabled={isSubmitting}><CheckCircle className="w-4 h-4"/></button>
                                    <button onClick={() => setEditingQuestionId(null)} className="text-gray-400"><X className="w-4 h-4"/></button>
                                </div>
                             ) : (
                                <>
                                    {isTeacher ? (
                                        <div className="text-white">
                                            <RichContentRenderer text={q.reply.burmese} />
                                        </div>
                                    ) : (
                                        <div className="text-yellow-300">
                                            <RichContentRenderer text={replyFor(q.reply)} />
                                        </div>
                                    )}

                                    <div className="mt-2 flex items-center justify-end space-x-2">
                                        <button
                                            onClick={() => !isTeacher && handleLike(q.id, q.reply.likes)}
                                            className={`flex items-center text-xs space-x-1 ${q.reply.likes?.includes(userId) ? 'text-pink-500' : 'text-gray-500 hover:text-pink-400'} disabled:opacity-50`}
                                            disabled={isTeacher || isSubmitting}
                                        >
                                            <ThumbsUp className={`w-3 h-3 ${q.reply.likes?.includes(userId) ? 'fill-current' : ''}`} />
                                            <span>{q.reply.likes?.length || 0}</span>
                                        </button>
                                    </div>
                                </>
                             )}
                        </div>
                    ) : (
                        isTeacher && (
                            <div className="mt-2 pl-4">
                                {replyingTo === q.id ? (
                                    <div className="flex flex-col space-y-2">
                                        <textarea
                                            value={replyText}
                                            onChange={e => setReplyText(e.target.value)}
                                            placeholder="Reply in Burmese... (Supports **bold**, links, etc.)"
                                            className="flex-1 bg-gray-900 text-white text-sm p-2 rounded border border-gray-600 w-full"
                                            rows="3"
                                            disabled={isSubmitting}
                                        />
                                        <div className="flex justify-between items-center">
                                            <FormattingHelp />
                                            <div className="flex gap-2">
                                                <button onClick={() => handleReply(q.id)} disabled={isSubmitting} className="bg-green-600 px-3 py-1 rounded hover:bg-green-700 flex items-center text-xs">
                                                    {isSubmitting ? <RotateCw className="w-3 h-3 text-white animate-spin mr-1"/> : <Send className="w-3 h-3 text-white mr-1" />} Reply
                                                </button>
                                                <button onClick={() => setReplyingTo(null)} className="text-gray-400 text-xs">Cancel</button>
                                            </div>
                                        </div>
                                    </div>
                                ) : (
                                    <button onClick={() => setReplyingTo(q.id)} className="text-xs text-blue-400 flex items-center hover:text-blue-300"><CornerDownRight className="w-3 h-3 mr-1"/> Reply</button>
                                )}
                            </div>
                        )
                    )}
                </div>
            ))}

            {!isTeacher && (
                <div className="flex flex-col space-y-2 mt-4 pt-2 border-t border-gray-700">
                    <textarea
                        value={newQuestion}
                        onChange={e => setNewQuestion(e.target.value)}
                        placeholder={`Ask your question in ${translationTarget || 'English'}...`}
                        className="flex-1 bg-gray-900 text-white text-sm p-2 rounded border border-gray-600 focus:border-indigo-500 focus:outline-none w-full"
                        rows="2"
                        disabled={isSubmitting}
                    />
                    <div className="flex justify-between items-center">
                        <FormattingHelp />
                        <button onClick={handleAsk} disabled={isLoading || isSubmitting || !newQuestion} className="bg-indigo-600 px-4 py-1.5 rounded text-white flex items-center hover:bg-indigo-700 disabled:bg-gray-600 text-sm">
                            {isSubmitting ? <RotateCw className="w-4 h-4 animate-spin"/> : <Send className="w-4 h-4 mr-1" />} Ask
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

// ====================================================================
// Main App Component
// ====================================================================

// Teacher: reorder a lesson and move it to another course
const LessonOrganizer = ({ idx, total, canReorder, showCourseSelect, courseId, courseList, onMove, onChangeCourse }) => (
    <div className="flex flex-wrap items-center gap-2 mb-1 px-1 text-xs text-gray-400">
        {canReorder && (
            <>
                <button type="button" onClick={() => onMove(-1)} disabled={idx === 0} className="p-1 rounded bg-gray-700 hover:bg-gray-600 disabled:opacity-30" title="Move up"><ChevronUp className="w-4 h-4" /></button>
                <button type="button" onClick={() => onMove(1)} disabled={idx === total - 1} className="p-1 rounded bg-gray-700 hover:bg-gray-600 disabled:opacity-30" title="Move down"><ChevronDown className="w-4 h-4" /></button>
            </>
        )}
        {showCourseSelect && (
            <>
                <span>Course:</span>
                <select value={courseId} onChange={e => onChangeCourse(e.target.value)} className="bg-gray-900 border border-gray-600 rounded px-2 py-1 text-gray-200 text-xs font-burmese">
                    {courseList.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
                </select>
            </>
        )}
    </div>
);

// Student: the list of courses to choose from
const CourseGrid = ({ courses, countFor, doneFor, onOpen }) => (
    <div className="grid sm:grid-cols-2 gap-4">
        {courses.map(c => {
            const total = countFor(c.id), done = doneFor(c.id);
            const pct = total ? Math.round((done / total) * 100) : 0;
            return (
                <button key={c.id} onClick={() => onOpen(c.id)} className="text-left bg-gray-800 hover:bg-gray-700 border border-gray-700 hover:border-purple-500 rounded-xl p-5 shadow-lg transition">
                    <div className="flex items-center gap-3 mb-3">
                        <div className="p-2 bg-purple-600/30 rounded-lg shrink-0"><Folder className="w-6 h-6 text-purple-300" /></div>
                        <h3 className="text-xl font-bold text-purple-200 font-burmese break-words">{c.title}</h3>
                    </div>
                    <div className="text-sm text-gray-400 mb-2">{total} lesson(s) · {done} read</div>
                    <div className="h-2 bg-gray-700 rounded-full overflow-hidden"><div className="h-full bg-green-500" style={{ width: pct + '%' }} /></div>
                </button>
            );
        })}
    </div>
);

const App = () => {
    const [isAuthReady, setIsAuthReady] = useState(false);
    const [userId, setUserId] = useState(null);
    const [teacherId, setTeacherId] = useState(null);
    const [roleLoaded, setRoleLoaded] = useState(false);
    const [lessons, setLessons] = useState([]);
    const [progress, setProgress] = useState({});
    const [currentRole, setCurrentRole] = useState('Student');
    const [translationTarget, setTranslationTarget] = useState('Vietnamese');
    const [isLoading, setIsLoading] = useState(false);
    const [editingLesson, setEditingLesson] = useState(null);
    const [newLessonTitle, setNewLessonTitle] = useState('');
    const [newLessonContent, setNewLessonContent] = useState('');
    const [sourceText, setSourceText] = useState('');   // not saved: only fed to the AI explainer
    const [isExplaining, setIsExplaining] = useState(false);
    const contentAreaRef = useRef(null);
    const [message, setMessage] = useState('');
    const [showPasswordModal, setShowPasswordModal] = useState(false);
    const [teacherPassword, setTeacherPassword] = useState('');

    // Quiz + student state
    const [userName, setUserName] = useState(() => safeGet('studentName'));
    const [scores, setScores] = useState([]);
    const [quizDone, setQuizDone] = useState({});
    const [activeQuiz, setActiveQuiz] = useState(null);
    const [quizBusyId, setQuizBusyId] = useState(null);
    const [gift, setGift] = useState(false);
    const [floatNote, setFloatNote] = useState(null);
    const [deleteTarget, setDeleteTarget] = useState(null);

    // Courses (lesson groups)
    const [courses, setCourses] = useState([]);
    const [newCourseTitle, setNewCourseTitle] = useState('');
    const [teacherCourseId, setTeacherCourseId] = useState('all');   // which course the teacher is working in
    const [lessonCourseId, setLessonCourseId] = useState(GENERAL);   // course for the lesson being written
    const [selectedCourseId, setSelectedCourseId] = useState(null);  // course the student opened
    const lastAnnouncementId = useRef(null);
    const currentRoleRef = useRef(currentRole);
    currentRoleRef.current = currentRole;

    const showMessage = (text, duration = 3000) => {
        setMessage(text);
        setTimeout(() => setMessage(''), duration);
    };

    useEffect(() => {
        if (!firebaseConfig.apiKey) return setIsAuthReady(true);
        app = initializeApp(firebaseConfig);
        db = getFirestore(app);
        auth = getAuth(app);

        const init = async () => {
            initialAuthToken ? await signInWithCustomToken(auth, initialAuthToken) : await signInAnonymously(auth);
        };
        const unsub = onAuthStateChanged(auth, u => {
            setUserId(u ? u.uid : null);
            setIsAuthReady(true);
        });
        init();
        return () => unsub();
    }, []);

    useEffect(() => {
        if (!db || !userId) return;
        const unsubs = [];

        // Fetch Teacher Role
        const roleRef = doc(db, 'artifacts', appId, 'public', 'data', 'settings', 'roles');
        unsubs.push(onSnapshot(roleRef, (snap) => {
            if (snap.exists()) {
                const tid = snap.data().teacherId;
                setTeacherId(tid);
                // Auto switch role if the user logging in is indeed the teacher
                if (userId === tid && currentRoleRef.current !== 'Teacher') {
                    setCurrentRole('Teacher');
                }
            } else {
                // Do NOT assign automatically. Wait for user to claim.
                setTeacherId(null);
            }
            setRoleLoaded(true);
        }, () => setRoleLoaded(true)));

        // Fetch Lessons
        const q = query(collection(db, 'artifacts', appId, 'public', 'data', 'lessons'));
        unsubs.push(onSnapshot(q, (snap) => {
            setLessons(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a,b) => millis(a.timestamp) - millis(b.timestamp)));
        }));

        // Fetch Courses
        unsubs.push(onSnapshot(coursesCol(), (snap) => {
            setCourses(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        }, () => {}));

        // Fetch Progress (hidden lessons)
        unsubs.push(onSnapshot(doc(db, 'artifacts', appId, 'users', userId, 'progress', 'hiddenLessons'), (snap) => {
            setProgress(snap.exists() ? snap.data() : {});
        }));

        // Quizzes this user finished
        unsubs.push(onSnapshot(userQuizCol(userId), (snap) => {
            const done = {};
            snap.forEach(d => { const x = d.data(); done[x.lessonId || d.id] = { score: x.score, lang: x.lang }; });
            setQuizDone(done);
        }, () => {}));

        // Leaderboard
        unsubs.push(onSnapshot(scoresCol(), (snap) => {
            const list = [];
            snap.forEach(d => { const x = d.data(); if (x.studentName) list.push({ id: d.id, ...x }); });
            setScores(list.sort((a, b) => (b.score || 0) - (a.score || 0)));
        }, () => {}));

        // "Student finished a quiz" pop-up
        unsubs.push(onSnapshot(announcementsCol(), (snap) => {
            if (snap.empty) return;
            const list = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => millis(b.timestamp) - millis(a.timestamp));
            const latest = list[0];
            if (latest.id === lastAnnouncementId.current) return;
            const first = lastAnnouncementId.current === null;
            lastAnnouncementId.current = latest.id;
            const age = Date.now() - (millis(latest.timestamp) || Date.now());
            if (!first && age < 60000 && (latest.userId !== userId || currentRoleRef.current === 'Teacher')) {
                setFloatNote({ name: latest.studentName, title: latest.lessonTitle });
                setTimeout(() => setFloatNote(null), 5000);
            }
        }, () => {}));

        return () => unsubs.forEach(u => u && u());
    }, [isAuthReady, userId]);

    const isTeacher = userId && userId === teacherId;

    // --- Courses: derived values ---
    const courseIds = new Set(courses.map(c => c.id));
    const courseOf = (l) => (l.courseId && courseIds.has(l.courseId)) ? l.courseId : GENERAL;
    const sortedCourses = [...courses].sort((a, b) => (a.order || 0) - (b.order || 0));
    const generalCount = lessons.filter(l => courseOf(l) === GENERAL).length;
    const courseList = [...sortedCourses, ...((generalCount > 0 || sortedCourses.length === 0) ? [{ id: GENERAL, title: 'General · အထွေထွေ', virtual: true }] : [])];
    const countFor = (id) => lessons.filter(l => courseOf(l) === id).length;
    const doneFor = (id) => lessons.filter(l => courseOf(l) === id && l.completedBy && l.completedBy.includes(userId)).length;
    const courseTitleOf = (id) => (courseList.find(c => c.id === id) || {}).title || '';
    // teacher side
    const tCourse = (teacherCourseId === 'all' || courseList.some(c => c.id === teacherCourseId)) ? teacherCourseId : 'all';
    const teacherLessons = tCourse === 'all' ? lessons : lessons.filter(l => courseOf(l) === tCourse);
    const selCourse = courses.find(c => c.id === tCourse);
    const eCourse = tCourse !== 'all' ? tCourse : (courseList.some(c => c.id === lessonCourseId) ? lessonCourseId : (courseList[0] ? courseList[0].id : GENERAL));
    // student side
    const studentCourses = courseList.filter(c => !c.hidden);
    const sCourseId = studentCourses.some(c => c.id === selectedCourseId) ? selectedCourseId : (studentCourses.length === 1 ? studentCourses[0].id : null);
    const studentLessons = sCourseId ? lessons.filter(l => courseOf(l) === sCourseId) : [];

    // Show the student as "online" on the leaderboard
    useEffect(() => {
        if (!db || !userId || !userName || isTeacher) return;
        const ping = () => setDoc(doc(scoresCol(), userId), { studentName: userName, lastActive: serverTimestamp() }, { merge: true }).catch(() => {});
        ping();
        const t = setInterval(ping, 60000);
        return () => clearInterval(t);
    }, [userId, userName, isTeacher, isAuthReady]);

    const handleJoin = (name) => {
        safeSet('studentName', name);
        setUserName(name);
    };

    const handleChangeName = () => {
        safeSet('studentName', '');
        setUserName('');
        setActiveQuiz(null);
    };

    const claimTeacherRole = () => {
        setShowPasswordModal(true);
    };

    const handleClaimTeacherSubmit = async () => {
        if (teacherPassword === "123") {
            const roleRef = doc(db, 'artifacts', appId, 'public', 'data', 'settings', 'roles');
            await setDoc(roleRef, { teacherId: userId, assignedAt: serverTimestamp() });
            setCurrentRole('Teacher');
            setShowPasswordModal(false);
            setTeacherPassword('');
            showMessage("Successfully claimed Teacher role.");
        } else {
            showMessage("Incorrect password!");
            setTeacherPassword('');
            setShowPasswordModal(false);
        }
    };

    const handleExplain = async () => {
        if (!sourceText.trim()) return showMessage("Paste some text first.");
        if (newLessonContent.trim() && !window.confirm("Create New Lesson already has text. Replace it with the AI explanation?")) return;
        setIsExplaining(true);
        try {
            const r = await explainInBurmese(sourceText.trim());
            if (!r || !r.content) throw new Error("empty");
            setNewLessonContent(r.content.trim());
            if (!newLessonTitle.trim() && r.title) setNewLessonTitle(r.title.trim());
            showMessage("AI explanation is now in Create New Lesson. Double-click the text to add <h3>.");
        } catch (e) {
            showMessage("AI explanation failed. Please try again.");
        }
        setIsExplaining(false);
    };

    // Double-click inside the lesson text: insert <h3></h3> there (heading = section split)
    const handleContentDoubleClick = (e) => {
        const ta = e.target;
        const pos = ta.selectionStart;               // start of the double-clicked word
        const v = newLessonContent;
        const before = v.slice(0, pos), after = v.slice(pos);
        const pre = before === '' || before.endsWith('\n') ? '' : '\n';
        const ins = pre + '<h3></h3>\n';
        setNewLessonContent(before + ins + after);
        const caret = before.length + pre.length + 4;   // between <h3> and </h3>
        setTimeout(() => { const t = contentAreaRef.current; if (t) { t.focus(); t.setSelectionRange(caret, caret); } }, 0);
    };

    // Splits "<h3>Title</h3> body ... <h3>Title2</h3> body2" into [{title, content}, ...]
    const splitByH3 = (text) => {
        const re = /<h3[^>]*>([\s\S]*?)<\/h3>/gi;
        const found = [...text.matchAll(re)];
        if (found.length === 0) return null;
        const clean = (s) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        const parts = [];
        const preface = text.slice(0, found[0].index).trim();
        if (preface) parts.push({ title: null, content: preface });
        found.forEach((m, i) => {
            const start = m.index + m[0].length;
            const end = i + 1 < found.length ? found[i + 1].index : text.length;
            parts.push({ title: clean(m[1]), content: text.slice(start, end).trim() });
        });
        return parts;
    };

    const handleBulkSave = async (parts) => {
        const lessonsToSave = [];
        parts.forEach(p => {
            if (!p.title) {
                // text before the first <h3>: use the typed title if there is one
                if (newLessonTitle.trim()) lessonsToSave.push({ title: newLessonTitle.trim(), content: p.content });
            } else if (p.content) {
                lessonsToSave.push(p);
            }
        });
        if (lessonsToSave.length === 0) return showMessage("No lessons found (each <h3> title needs text below it).");
        setIsLoading(true);
        try {
            const base = Date.now();
            for (let i = 0; i < lessonsToSave.length; i++) {
                const ref = doc(collection(db, 'artifacts', appId, 'public', 'data', 'lessons'));
                await setDoc(ref, {
                    title: lessonsToSave[i].title,
                    burmeseContent: lessonsToSave[i].content,
                    timestamp: new Date(base + i * 1000), // keeps the original order
                    userId,
                    courseId: eCourse === GENERAL ? null : eCourse,
                    translations: null,
                    quizzes: null,
                    completedBy: []
                });
            }
            setNewLessonTitle(''); setNewLessonContent('');
            showMessage(`${lessonsToSave.length} lessons saved successfully.`);
        } catch (e) { console.error(e); showMessage(e.message); }
        finally { setIsLoading(false); }
    };

    const handleSaveLesson = async (e) => {
        e.preventDefault();
        if (!editingLesson) {
            const parts = splitByH3(newLessonContent);
            if (parts) return handleBulkSave(parts);
        }
        if (!newLessonTitle.trim() || !newLessonContent.trim()) return showMessage("Fields required!");
        setIsLoading(true);
        try {
            const data = {
                title: newLessonTitle.trim(),
                burmeseContent: newLessonContent.trim(),
                userId,
                courseId: eCourse === GENERAL ? null : eCourse,
                translations: null,
                quizzes: null,
                completedBy: editingLesson ? (editingLesson.completedBy || []) : []
            };
            if (!editingLesson) data.timestamp = serverTimestamp();
            const ref = editingLesson
                ? doc(db, 'artifacts', appId, 'public', 'data', 'lessons', editingLesson.id)
                : doc(collection(db, 'artifacts', appId, 'public', 'data', 'lessons'));

            await setDoc(ref, data, { merge: true });
            setNewLessonTitle(''); setNewLessonContent(''); setEditingLesson(null);
            showMessage("Lesson saved successfully.");
        } catch (e) { console.error(e); showMessage(e.message); }
        finally { setIsLoading(false); }
    };

    const lessonRef = (id) => doc(db, 'artifacts', appId, 'public', 'data', 'lessons', id);

    // --- Course handlers (teacher) ---
    const handleAddCourse = async () => {
        const title = newCourseTitle.trim();
        if (!title) return showMessage("Type a course title first.");
        try {
            const maxOrder = courses.reduce((m, c) => Math.max(m, c.order || 0), 0);
            const ref = await addDoc(coursesCol(), { title, order: maxOrder + 1, hidden: false, createdAt: serverTimestamp() });
            setNewCourseTitle('');
            setTeacherCourseId(ref.id);
            setLessonCourseId(ref.id);
            showMessage("Course added.");
        } catch (e) { showMessage("Error: " + e.message); }
    };

    const handleRenameCourse = async (c) => {
        const t = window.prompt("Course title", c.title);
        if (t === null || !t.trim()) return;
        try { await updateDoc(courseRef(c.id), { title: t.trim() }); }
        catch (e) { showMessage("Error: " + e.message); }
    };

    const handleToggleCourseHidden = async (c) => {
        try {
            await updateDoc(courseRef(c.id), { hidden: !c.hidden });
            showMessage(c.hidden ? "Course is now visible to students." : "Course is hidden from students.");
        } catch (e) { showMessage("Error: " + e.message); }
    };

    const handleDeleteCourse = async (c) => {
        const inside = lessons.filter(l => l.courseId === c.id);
        if (!window.confirm(`Delete the course "${c.title}"?\n${inside.length} lesson(s) are NOT deleted. They move to "General".`)) return;
        try {
            await Promise.all(inside.map(l => updateDoc(lessonRef(l.id), { courseId: null })));
            await deleteDoc(courseRef(c.id));
            setTeacherCourseId('all');
            showMessage("Course deleted.");
        } catch (e) { showMessage("Error: " + e.message); }
    };

    const handleMoveCourse = async (c, dir) => {
        const arr = [...sortedCourses];
        const i = arr.findIndex(x => x.id === c.id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return;
        [arr[i], arr[j]] = [arr[j], arr[i]];
        try { await Promise.all(arr.map((x, k) => x.order === k + 1 ? null : updateDoc(courseRef(x.id), { order: k + 1 }))); }
        catch (e) { showMessage("Error: " + e.message); }
    };

    // Move a lesson up/down inside the list the teacher sees (swaps the two dates)
    const handleMoveLesson = async (list, idx, dir) => {
        const j = idx + dir;
        if (j < 0 || j >= list.length) return;
        const a = list[idx], b = list[j];
        let newA = b.timestamp, newB = a.timestamp;
        if (millis(a.timestamp) === millis(b.timestamp)) {   // same date: nudge a by 1 ms
            newA = new Date(millis(b.timestamp) + dir);
            newB = b.timestamp;
        }
        try {
            await Promise.all([
                updateDoc(lessonRef(a.id), { timestamp: newA }),
                updateDoc(lessonRef(b.id), { timestamp: newB })
            ]);
        } catch (e) { showMessage("Error: " + e.message); }
    };

    const handleChangeLessonCourse = async (l, courseId) => {
        try {
            await updateDoc(lessonRef(l.id), { courseId: courseId === GENERAL ? null : courseId });
            showMessage("Lesson moved to \"" + courseTitleOf(courseId) + "\".");
        } catch (e) { showMessage("Error: " + e.message); }
    };

    // Translate one lesson (+ cover picture)
    const translateOne = async (lesson) => {
        const res = await translateLesson(lesson.title, lesson.burmeseContent);
        // New translation -> old quizzes no longer match
        await setDoc(lessonRef(lesson.id), { translations: res, quizzes: null }, { merge: true });
        // Cover picture (optional: a failure here does not matter)
        if (!lesson.imageUrl) {
            try {
                const img = await generateLessonImage(`A beautiful, elegant, and colorful children's book illustration for a lesson about: ${res.englishTitle || lesson.title}. No text.`);
                if (img) await setDoc(lessonRef(lesson.id), { imageUrl: img }, { merge: true });
            } catch (imgError) { console.log("Cover picture skipped:", imgError); }
        }
    };

    const isTranslatedLesson = (l) => !!(l.translations && (l.translations.english || l.translations.vietnamese));

    // The pressed lesson, then the next 5 lessons below it in the same course (one after another).
    // Lessons that are already translated are skipped.
    const handleTranslate = async (lesson) => {
        const sameCourse = lessons.filter(l => courseOf(l) === courseOf(lesson));
        const idx = sameCourse.findIndex(l => l.id === lesson.id);
        const following = sameCourse.slice(idx + 1, idx + 6).filter(l => !isTranslatedLesson(l));
        const queue = [lesson, ...following];
        setIsLoading(true);
        let done = 0;
        try {
            for (const item of queue) {
                showMessage(`Translating ${done + 1}/${queue.length}: ${item.title}`, 30000);
                await translateOne(item);
                done++;
            }
            showMessage(queue.length > 1 ? `Translation complete (${done} lessons).` : "Translation complete.");
        } catch (e) {
            showMessage("Error: " + e.message + (queue.length > 1 ? ` (${done}/${queue.length} lessons done)` : ''), 8000);
        } finally { setIsLoading(false); }
    };

    const handleMakeImage = async (lesson) => {
        setIsLoading(true);
        showMessage("Making the cover picture...");
        try {
            const title = lesson.translations?.englishTitle || lesson.title;
            const img = await generateLessonImage(`A beautiful, elegant, and colorful children's book illustration for a lesson about: ${title}. No text.`);
            if (img) { await setDoc(lessonRef(lesson.id), { imageUrl: img }, { merge: true }); showMessage("Cover picture saved."); }
            else showMessage("Error: no picture came back.");
        } catch (e) { showMessage("Error: " + e.message); }
        finally { setIsLoading(false); }
    };

    // Teacher: make all quizzes now (instead of when the first student presses Quiz)
    const handleMakeQuizzes = async (lesson) => {
        setIsLoading(true);
        try {
            let made = 0;
            for (const lang of Object.keys(LANGS)) {
                const { title, content } = getLessonText(lesson, lang);
                if (!content) continue;
                showMessage(`Making the ${LANGS[lang].label} quiz...`, 8000);
                const questions = await generateQuiz(title, content, lang);
                if (questions.length) { await setDoc(lessonRef(lesson.id), { quizzes: { [lang]: questions } }, { merge: true }); made++; }
            }
            showMessage(made ? `${made} quiz(zes) saved.` : "Error: translate the lesson first.");
        } catch (e) { showMessage("Error: " + e.message); }
        finally { setIsLoading(false); }
    };

    // Quiz: take the saved one, or make it with AI the first time
    const getOrMakeQuiz = async (lesson, lang) => {
        let questions = lesson.quizzes?.[lang];
        if (questions && questions.length) return questions;
        const { title, content } = getLessonText(lesson, lang);
        if (!content) throw new Error("This language is not ready yet — the teacher must translate the lesson first.");
        questions = await generateQuiz(title, content, lang);
        if (!questions.length) throw new Error("AI gave no questions. Please try again.");
        await setDoc(lessonRef(lesson.id), { quizzes: { [lang]: questions } }, { merge: true });
        return questions;
    };

    const handleStartQuiz = async (lesson, lang) => {
        if (quizDone[lesson.id] && !isTeacher) return;
        setQuizBusyId(lesson.id);
        try {
            const questions = await getOrMakeQuiz(lesson, lang);
            setActiveQuiz({ lesson, lang, questions, preview: !!isTeacher });
        } catch (e) { console.error(e); showMessage("Error: " + e.message, 6000); }
        finally { setQuizBusyId(null); }
    };

    const handlePreviewQuiz = (lesson, lang) => {
        const questions = lesson.quizzes?.[lang];
        if (questions?.length) { setCurrentRole('Student'); setActiveQuiz({ lesson, lang, questions, preview: true }); }
    };

    const handleFinishQuiz = async (totalScore) => {
        const run = activeQuiz;
        if (!run) return;
        if (run.preview || !userId) { setActiveQuiz(null); showMessage(`Preview finished: ${totalScore} points (not saved).`, 4000); return; }
        try {
            await runTransaction(db, async (tx) => {
                const progressRef = doc(userQuizCol(userId), run.lesson.id);
                const scoreRef = doc(scoresCol(), userId);
                // all reads first
                const progressDoc = await tx.get(progressRef);
                const scoreDoc = await tx.get(scoreRef);
                if (progressDoc.exists()) return;
                // then writes
                tx.set(progressRef, { lessonId: run.lesson.id, lang: run.lang, score: totalScore, timestamp: serverTimestamp(), completed: true });
                const cur = scoreDoc.exists() ? (Number(scoreDoc.data().score) || 0) : 0;
                const cnt = scoreDoc.exists() ? (Number(scoreDoc.data().completedCount) || 0) : 0;
                tx.set(scoreRef, { userId, studentName: userName, score: cur + totalScore, completedCount: cnt + 1, timestamp: serverTimestamp(), lastActive: serverTimestamp() }, { merge: true });
            });
            await addDoc(announcementsCol(), { studentName: userName, lessonTitle: getLessonText(run.lesson, run.lang).title, userId, timestamp: serverTimestamp() });
            setActiveQuiz(null);
            fireworks();
            setGift(true);
            setTimeout(() => setGift(false), 4500);
        } catch (e) { console.error(e); setActiveQuiz(null); showMessage("Error: could not save the score. " + e.message, 6000); }
    };

    const handleMarkComplete = async (lessonId) => {
        if(!userId) return;
        try {
            await updateDoc(lessonRef(lessonId), {
                completedBy: arrayUnion(userId)
            });
            showMessage("Marked as read.");
        } catch (e) { console.error(e); }
    };

    const handleToggleHide = async (id, hidden) => {
        if(!userId) return;
        await setDoc(doc(db, 'artifacts', appId, 'users', userId, 'progress', 'hiddenLessons'), { [id]: { isHidden: !hidden } }, { merge: true });
    };

    const handleEdit = (l) => {
        setEditingLesson(l);
        setLessonCourseId(courseOf(l));
        setNewLessonTitle(l.title);
        setNewLessonContent(l.burmeseContent);
    };

    const handleConfirmDelete = async () => {
        const target = deleteTarget;
        setDeleteTarget(null);
        if (!target) return;
        try {
            await deleteDoc(lessonRef(target.id));
            showMessage("Lesson deleted.");
        } catch (e) { showMessage("Error: " + e.message); }
    };

    const handleExportLessons = async () => {
        setIsLoading(true);
        showMessage("Preparing export... Please wait.");
        try {
            // Fetch all lessons AND their questions/replies for full backup
            const data = await Promise.all(lessons.map(async (lesson) => {
                const qSnap = await getDocs(collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lesson.id, 'questions'));
                const questions = qSnap.docs.map(d => {
                    const qData = d.data();
                    return {
                        ...qData,
                        timestamp: qData.timestamp?.toMillis() || null,
                        reply: qData.reply ? { ...qData.reply, timestamp: qData.reply.timestamp?.toMillis() || null } : null
                    };
                });

                return {
                    title: lesson.title,
                    burmeseContent: lesson.burmeseContent,
                    translations: lesson.translations || null,
                    quizzes: lesson.quizzes || null,
                    imageUrl: lesson.imageUrl || null,
                    completedBy: lesson.completedBy || [],
                    timestamp: millis(lesson.timestamp) || null,
                    courseTitle: courseOf(lesson) === GENERAL ? null : courseTitleOf(courseOf(lesson)),
                    questions: questions
                };
            }));

            const jsonString = JSON.stringify(data, null, 2);
            const blob = new Blob([jsonString], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `lessons_backup_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            showMessage("Data exported successfully.");
        } catch (e) {
            console.error("Export error:", e);
            showMessage("Error exporting data.");
        } finally {
            setIsLoading(false);
        }
    };

    const handleImportLessons = (event) => {
        const file = event.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const importedData = JSON.parse(e.target.result);
                if (!Array.isArray(importedData)) throw new Error("File content must be a JSON array.");

                setIsLoading(true);
                showMessage("Importing lessons and Q&A...");
                const lessonsColRef = collection(db, 'artifacts', appId, 'public', 'data', 'lessons');

                // Courses: reuse a course with the same title, or create it
                const titleToId = {};
                courses.forEach(c => { titleToId[c.title] = c.id; });
                let nextOrder = courses.reduce((m, c) => Math.max(m, c.order || 0), 0) + 1;
                const ensureCourse = async (title) => {
                    if (!title) return null;
                    if (titleToId[title]) return titleToId[title];
                    const ref = await addDoc(coursesCol(), { title, order: nextOrder++, hidden: false, createdAt: serverTimestamp() });
                    titleToId[title] = ref.id;
                    return ref.id;
                };

                for (const item of importedData) {
                    if (item.title && item.burmeseContent) {
                        const lessonData = {
                            title: item.title,
                            burmeseContent: item.burmeseContent,
                            translations: item.translations || null,
                            quizzes: item.quizzes || null,
                            completedBy: item.completedBy || [],
                            timestamp: item.timestamp ? new Date(item.timestamp) : serverTimestamp(),
                            courseId: await ensureCourse(item.courseTitle),
                            userId: userId
                        };
                        if (item.imageUrl) lessonData.imageUrl = item.imageUrl;
                        const docRef = await addDoc(lessonsColRef, lessonData);

                        // Restore questions if available
                        if (item.questions && Array.isArray(item.questions)) {
                            const qColRef = collection(db, 'artifacts', appId, 'public', 'data', 'lessons', docRef.id, 'questions');
                            for (const q of item.questions) {
                                await addDoc(qColRef, {
                                    ...q,
                                    timestamp: q.timestamp ? new Date(q.timestamp) : serverTimestamp(),
                                    reply: q.reply ? { ...q.reply, timestamp: q.reply.timestamp ? new Date(q.reply.timestamp) : new Date() } : null
                                });
                            }
                        }
                    }
                }
                showMessage(`Successfully imported ${importedData.length} lessons.`);
            } catch (error) {
                console.error("Error importing lessons:", error);
                showMessage(`Error importing: ${error.message}`, 7000);
            } finally {
                setIsLoading(false);
                event.target.value = ''; // Reset input to allow re-importing the same file
            }
        };
        reader.readAsText(file);
    };

    if (!isAuthReady) return <div className="min-h-screen bg-gray-900 flex justify-center items-center text-teal-400"><RotateCw className="animate-spin w-8 h-8"/></div>;

    if (!firebaseConfig.apiKey) {
        return (
            <div className="min-h-screen bg-gray-900 text-white flex items-center justify-center p-6">
                <div className="max-w-md bg-gray-800 border border-red-500 rounded-xl p-6 text-center">
                    <h2 className="text-xl font-bold text-red-300 mb-2">Firebase config missing</h2>
                    <p className="text-gray-300 text-sm">.env ဖိုင် (သို့) GitHub Secrets ထဲမှာ VITE_FIREBASE_* တန်ဖိုးတွေ ထည့်ပါ။</p>
                </div>
            </div>
        );
    }

    const needsName = currentRole !== 'Teacher' && !isTeacher && !userName;

    return (
        <div className="min-h-screen bg-gray-900 text-white font-sans p-4 sm:p-8 relative">
            <style>{`.font-burmese, .font-burmese * { font-family: 'Padauk', sans-serif; }
            @keyframes dropDownGift { 0% { transform: translateY(-100vh) rotate(-20deg) scale(0.5); opacity: 0; } 50% { transform: translateY(10vh) rotate(10deg) scale(1.2); opacity: 1; } 75% { transform: translateY(-5vh) rotate(-5deg) scale(0.9); } 100% { transform: translateY(0) rotate(0deg) scale(1); opacity: 1; } }
            @keyframes noteInOut { 0% { opacity: 0; transform: translate(-50%, -20px); } 10% { opacity: 1; transform: translate(-50%, 0); } 90% { opacity: 1; transform: translate(-50%, 0); } 100% { opacity: 0; transform: translate(-50%, -20px); } }`}</style>

            {/* Global Sticky Loading Indicator */}
            {isLoading && (
                <div className="fixed bottom-6 right-6 bg-teal-900/90 border border-teal-500 text-teal-100 px-5 py-3 rounded-full shadow-[0_0_20px_rgba(20,184,166,0.4)] flex items-center space-x-3 z-50 backdrop-blur-sm animate-pulse">
                    <RotateCw className="w-5 h-5 animate-spin text-teal-400" />
                    <span className="font-bold text-sm tracking-wide">Processing...</span>
                </div>
            )}

            {/* A student finished a quiz */}
            {floatNote && (
                <div className="fixed top-5 left-1/2 z-[60] min-w-[300px] p-4 bg-indigo-600 text-white rounded-lg shadow-xl flex items-center space-x-3" style={{ animation: 'noteInOut 5s forwards' }}>
                    <span className="text-2xl">🌟</span>
                    <div>
                        <div className="font-bold">{floatNote.name} has completed a quiz!</div>
                        <p className="text-sm opacity-90">{floatNote.title}</p>
                    </div>
                </div>
            )}

            {/* Gift box after a quiz */}
            {gift && (
                <div className="fixed inset-0 pointer-events-none flex items-center justify-center z-[70]">
                    <div style={{ fontSize: '180px', animation: 'dropDownGift 1.5s cubic-bezier(0.25, 1, 0.5, 1) forwards', filter: 'drop-shadow(0 10px 15px rgba(0,0,0,0.3))' }}>🎁</div>
                </div>
            )}

            <div className="max-w-4xl mx-auto">
                <header className="mb-6 flex justify-between items-center bg-gray-800 p-4 rounded-xl shadow-lg border border-gray-700">
                   <div className="flex items-center space-x-2 flex-wrap gap-y-2">
                        {isTeacher ? (
                            <button onClick={() => { setActiveQuiz(null); setCurrentRole(currentRole === 'Teacher' ? 'Student' : 'Teacher'); }} className={`px-4 py-2 font-bold rounded shadow-lg transform transition hover:scale-105 ${currentRole === 'Teacher' ? 'bg-purple-600 hover:bg-purple-700' : 'bg-teal-600 hover:bg-teal-700'}`}>
                                {currentRole === 'Teacher' ? 'Switch to Student' : 'Switch to Teacher'}
                            </button>
                        ) : (
                            <>
                                <span className="bg-gray-700 px-3 py-1 rounded text-gray-300 font-medium">{userName ? `Student: ${userName}` : 'Student'}</span>
                                {userName && (
                                    <button onClick={handleChangeName} className="text-xs text-gray-400 hover:text-white underline">Change name</button>
                                )}
                                {!teacherId && roleLoaded && (
                                    <button onClick={claimTeacherRole} className="ml-2 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-medium text-sm transition flex items-center">
                                        Claim Teacher Role
                                    </button>
                                )}
                            </>
                        )}
                   </div>
                   <div className="text-gray-400 text-sm font-semibold tracking-wide">{currentRole} View</div>
                </header>

                {message && <div className={`p-3 mb-4 rounded shadow text-center font-medium ${message.includes('Error') || message.includes('Incorrect') ? 'bg-red-800 text-red-100' : 'bg-green-800 text-green-100'}`}>{message}</div>}

                {currentRole === 'Teacher' ? (
                    <div className="space-y-6">
                        {/* Import/Export */}
                        <div className="flex flex-col sm:flex-row space-y-3 sm:space-y-0 sm:space-x-4 mb-2">
                            <div className="relative flex-1">
                                <input
                                    type="file"
                                    id="import-lessons"
                                    accept=".json"
                                    onChange={handleImportLessons}
                                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                    disabled={isLoading}
                                />
                                <label
                                    htmlFor="import-lessons"
                                    className="flex items-center justify-center p-3 bg-indigo-600 text-white font-semibold rounded-lg hover:bg-indigo-700 transition duration-200 shadow-md cursor-pointer disabled:opacity-50"
                                >
                                    {isLoading ? <RotateCw className="w-5 h-5 mr-2 animate-spin" /> : <Upload className="w-5 h-5 mr-2" />}
                                    Import Lessons (Full Backup)
                                </label>
                            </div>
                            <button
                                onClick={handleExportLessons}
                                className="flex-1 p-3 bg-pink-600 text-white font-semibold rounded-lg hover:bg-pink-700 transition duration-200 shadow-md flex items-center justify-center disabled:opacity-50"
                                disabled={isLoading || lessons.length === 0}
                            >
                                <Download className="w-5 h-5 mr-2" />
                                Export Lessons (Full Backup)
                            </button>
                        </div>

                        {/* Courses (lesson groups) */}
                        <div className="bg-gray-800 p-6 rounded-xl shadow-xl border border-amber-700">
                            <h3 className="text-xl font-bold mb-1 text-amber-300">Courses · သင်ခန်းစာခေါင်းစဉ်များ</h3>
                            <p className="text-sm text-gray-400 mb-3">Add as many course titles as you like. Pick a course to work in it: new lessons are saved there, and you can reorder or move lessons. Students choose a course first.</p>
                            <div className="flex gap-2 mb-4">
                                <input value={newCourseTitle} onChange={e => setNewCourseTitle(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleAddCourse()} placeholder="New course title..." className="flex-1 p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-amber-500 focus:outline-none" />
                                <button type="button" onClick={handleAddCourse} className="px-5 bg-amber-600 hover:bg-amber-700 rounded font-bold transition">Add</button>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <button type="button" onClick={() => setTeacherCourseId('all')} className={`px-3 py-2 rounded text-sm font-medium transition ${tCourse === 'all' ? 'bg-amber-600 shadow-md' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}>All ({lessons.length})</button>
                                {courseList.map(c => (
                                    <button type="button" key={c.id} onClick={() => { setTeacherCourseId(c.id); setLessonCourseId(c.id); }} className={`px-3 py-2 rounded text-sm font-medium transition font-burmese flex items-center gap-1 ${tCourse === c.id ? 'bg-amber-600 shadow-md' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}>
                                        {c.hidden && <EyeOff className="w-3 h-3" />}
                                        {c.title} ({countFor(c.id)})
                                    </button>
                                ))}
                            </div>
                            {selCourse && (
                                <div className="mt-4 pt-3 border-t border-gray-700 flex flex-wrap items-center gap-2 text-sm">
                                    <span className="text-gray-400 font-burmese mr-1">{selCourse.title}:</span>
                                    <button type="button" onClick={() => handleMoveCourse(selCourse, -1)} className="p-2 bg-gray-700 hover:bg-gray-600 rounded" title="Move left"><ChevronLeft className="w-4 h-4" /></button>
                                    <button type="button" onClick={() => handleMoveCourse(selCourse, 1)} className="p-2 bg-gray-700 hover:bg-gray-600 rounded" title="Move right"><ChevronRight className="w-4 h-4" /></button>
                                    <button type="button" onClick={() => handleRenameCourse(selCourse)} className="px-3 py-2 bg-yellow-600 hover:bg-yellow-700 rounded flex items-center"><Edit2 className="w-4 h-4 mr-1" /> Rename</button>
                                    <button type="button" onClick={() => handleToggleCourseHidden(selCourse)} className="px-3 py-2 bg-gray-600 hover:bg-gray-500 rounded flex items-center">{selCourse.hidden ? <Eye className="w-4 h-4 mr-1" /> : <EyeOff className="w-4 h-4 mr-1" />}{selCourse.hidden ? 'Show to students' : 'Hide from students'}</button>
                                    <button type="button" onClick={() => handleDeleteCourse(selCourse)} className="px-3 py-2 bg-red-600 hover:bg-red-700 rounded flex items-center"><Trash2 className="w-4 h-4 mr-1" /> Delete</button>
                                </div>
                            )}
                        </div>

                        {/* AI explainer (source text is NOT saved) */}
                        <div className="bg-gray-800 p-6 rounded-xl shadow-xl border border-indigo-700">
                            <h3 className="text-xl font-bold mb-2 text-indigo-300">AI Explain (Burmese)</h3>
                            <p className="text-sm text-gray-400 mb-3">Paste any text here. AI explains it fully in Burmese (no facts left out) and puts the result into "Create New Lesson" below. This box is not saved.</p>
                            <textarea value={sourceText} onChange={e => setSourceText(e.target.value)} placeholder="Paste the source text here (any language)..." rows="6" className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-indigo-500 focus:outline-none" disabled={isExplaining}/>
                            <button type="button" onClick={handleExplain} disabled={isExplaining || isLoading} className="mt-3 w-full bg-indigo-600 p-3 rounded hover:bg-indigo-700 flex justify-center items-center font-bold shadow-lg transition">
                                {isExplaining ? <RotateCw className="animate-spin w-5 h-5 mr-2"/> : <Zap className="w-5 h-5 mr-2"/>}
                                {isExplaining ? 'Explaining...' : 'Explain in Burmese → Create New Lesson'}
                            </button>
                        </div>

                        {/* Editor */}
                        <div className="bg-gray-800 p-6 rounded-xl shadow-xl border border-gray-700">
                            <h3 className="text-xl font-bold mb-4 text-teal-300">{editingLesson ? 'Edit Lesson' : 'Create New Lesson'}</h3>
                            <form onSubmit={handleSaveLesson} className="space-y-4">
                                <input value={newLessonTitle} onChange={e => setNewLessonTitle(e.target.value)} placeholder="Lesson Title (Burmese)" className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-teal-500 focus:outline-none" disabled={isLoading}/>
                                {tCourse === 'all' ? (
                                    <div className="flex items-center gap-2 text-sm text-gray-300">
                                        <span>Save into course:</span>
                                        <select value={eCourse} onChange={e => setLessonCourseId(e.target.value)} className="flex-1 p-2 bg-gray-900 border border-gray-600 rounded text-white font-burmese">
                                            {courseList.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
                                        </select>
                                    </div>
                                ) : (
                                    <div className="text-sm text-gray-400">Saving into: <span className="text-amber-300 font-bold font-burmese">{courseTitleOf(eCourse)}</span></div>
                                )}
                                <textarea ref={contentAreaRef} onDoubleClick={handleContentDoubleClick} value={newLessonContent} onChange={e => setNewLessonContent(e.target.value)} placeholder="Lesson Content (Burmese) - double-click anywhere to insert <h3></h3> (heading / split point). Or paste many lessons: <h3>Title 1</h3> text... <h3>Title 2</h3> text..." rows="14" className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-teal-500 focus:outline-none" disabled={isLoading}/>
                                <FormattingHelp />
                                <div className="flex gap-2">
                                    <button type="submit" className="flex-1 bg-teal-600 p-3 rounded hover:bg-teal-700 flex justify-center items-center font-bold shadow-lg transition" disabled={isLoading}>
                                        {isLoading ? <RotateCw className="animate-spin w-5 h-5"/> : (editingLesson ? <Edit2 className="w-5 h-5 mr-2"/> : <BookOpen className="w-5 h-5 mr-2"/>)}
                                        {editingLesson ? 'Update' : 'Create'}
                                    </button>
                                    {editingLesson && <button type="button" onClick={() => { setEditingLesson(null); setNewLessonTitle(''); setNewLessonContent(''); }} className="bg-gray-600 p-3 rounded hover:bg-gray-500 transition">Cancel</button>}
                                </div>
                            </form>
                        </div>

                        <Leaderboard scores={scores} userId={userId} />

                        {/* List */}
                        <div className="space-y-4">
                            {teacherLessons.length === 0 && <p className="text-center text-gray-500 py-6">No lessons in this course yet.</p>}
                            {teacherLessons.map((l, idx) => (
                                <div key={l.id}>
                                <LessonOrganizer
                                    idx={idx}
                                    total={teacherLessons.length}
                                    canReorder={tCourse !== 'all'}
                                    showCourseSelect={tCourse === 'all'}
                                    courseId={courseOf(l)}
                                    courseList={courseList}
                                    onMove={(dir) => handleMoveLesson(teacherLessons, idx, dir)}
                                    onChangeCourse={(cid) => handleChangeLessonCourse(l, cid)}
                                />
                                <TeacherLessonItem
                                    lesson={l}
                                    onEdit={handleEdit}
                                    onTranslate={handleTranslate}
                                    onDelete={setDeleteTarget}
                                    onMakeQuiz={handleMakeQuizzes}
                                    onMakeImage={handleMakeImage}
                                    onPreviewQuiz={handlePreviewQuiz}
                                    isLoading={isLoading}
                                    userId={userId}
                                    showMessage={showMessage}
                                />
                                </div>
                            ))}
                        </div>
                    </div>
                ) : needsName ? (
                    <NameGate initialName={userName} onJoin={handleJoin} />
                ) : activeQuiz ? (
                    <QuizScreen
                        key={activeQuiz.lesson.id + activeQuiz.lang}
                        lesson={activeQuiz.lesson}
                        lang={activeQuiz.lang}
                        questions={activeQuiz.questions}
                        userName={userName}
                        isPreview={activeQuiz.preview}
                        onCancel={() => setActiveQuiz(null)}
                        onFinish={handleFinishQuiz}
                    />
                ) : (
                    <div className="space-y-6">
                        <div className="flex space-x-2 bg-gray-800 p-2 rounded-lg inline-block shadow">
                            {Object.keys(LANGS).map(lang => (
                                <button key={lang} onClick={() => setTranslationTarget(lang)} className={`px-4 py-2 rounded transition font-medium ${translationTarget === lang ? 'bg-pink-600 shadow-md scale-105' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}>{LANGS[lang].label}</button>
                            ))}
                        </div>

                        <Leaderboard scores={scores} userId={userId} />

                        {sCourseId === null ? (
                            studentCourses.length === 0
                                ? <p className="text-center text-gray-500 py-10">No courses yet.</p>
                                : <CourseGrid courses={studentCourses} countFor={countFor} doneFor={doneFor} onOpen={setSelectedCourseId} />
                        ) : (<>
                        <div className="flex items-center gap-3 flex-wrap">
                            {studentCourses.length > 1 && (
                                <button onClick={() => setSelectedCourseId(null)} className="px-3 py-2 bg-gray-800 hover:bg-gray-700 border border-gray-600 rounded-lg flex items-center text-sm transition"><ArrowLeft className="w-4 h-4 mr-1" /> Courses</button>
                            )}
                            <h2 className="text-xl font-bold text-purple-300 font-burmese break-words">{courseTitleOf(sCourseId)}</h2>
                        </div>
                        {studentLessons.length === 0 && <p className="text-center text-gray-500 py-6">No lessons in this course yet.</p>}
                        {/* Active and Hidden Lessons Rendered inline to maintain original order */}
                        {studentLessons.map(l => {
                            const isHidden = progress[l.id]?.isHidden;

                            if (isHidden) {
                                return (
                                    <HiddenLessonItem
                                        key={l.id}
                                        lesson={l}
                                        onToggleHide={handleToggleHide}
                                        translationTarget={translationTarget}
                                    />
                                );
                            }

                            return (
                                <StudentLessonItem
                                    key={l.id}
                                    lesson={l}
                                    progress={progress[l.id]}
                                    quizDone={quizDone[l.id]}
                                    quizBusy={quizBusyId === l.id}
                                    translationTarget={translationTarget}
                                    onStartQuiz={handleStartQuiz}
                                    onToggleHide={handleToggleHide}
                                    onMarkComplete={handleMarkComplete}
                                    isLoading={isLoading}
                                    userId={userId}
                                    userName={userName}
                                    showMessage={showMessage}
                                />
                            );
                        })}
                        </>)}
                    </div>
                )}
            </div>

            {showPasswordModal && (
                <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
                    <div className="bg-gray-800 p-6 rounded-xl border border-gray-600 shadow-2xl max-w-sm w-full">
                        <h3 className="text-xl font-bold text-teal-300 mb-4">Enter Teacher Password</h3>
                        <input
                            type="password"
                            value={teacherPassword}
                            onChange={(e) => setTeacherPassword(e.target.value)}
                            placeholder="Password (123)"
                            className="w-full bg-gray-900 text-white p-3 rounded border border-gray-600 mb-4 focus:border-teal-500 focus:outline-none"
                            autoFocus
                            onKeyDown={(e) => e.key === 'Enter' && handleClaimTeacherSubmit()}
                        />
                        <div className="flex justify-end gap-3">
                            <button onClick={() => { setShowPasswordModal(false); setTeacherPassword(''); }} className="px-4 py-2 text-gray-400 hover:text-white transition">Cancel</button>
                            <button onClick={handleClaimTeacherSubmit} className="px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded font-bold transition">Confirm</button>
                        </div>
                    </div>
                </div>
            )}

            {deleteTarget && (
                <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
                    <div className="bg-gray-800 p-6 rounded-xl border border-gray-600 shadow-2xl max-w-sm w-full">
                        <h3 className="text-xl font-bold text-red-300 mb-3">Delete this lesson?</h3>
                        <p className="text-gray-200 mb-4">"{deleteTarget.title}"</p>
                        <p className="text-gray-400 text-sm mb-4">The lesson and its translations and quizzes are removed for everyone. This cannot be undone.</p>
                        <div className="flex justify-end gap-3">
                            <button onClick={() => setDeleteTarget(null)} className="px-4 py-2 text-gray-400 hover:text-white transition">Cancel</button>
                            <button onClick={handleConfirmDelete} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded font-bold transition">Delete</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default App;
