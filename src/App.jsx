import React, { useState, useEffect, useRef } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, collection, doc, setDoc, updateDoc, arrayUnion, arrayRemove, onSnapshot, query, orderBy, serverTimestamp, addDoc, getDocs } from 'firebase/firestore';
import { BookOpen, Trash2, Edit2, Zap, Eye, EyeOff, RotateCw, Upload, Download, CheckCircle, MessageCircle, Send, CornerDownRight, ThumbsUp, X, ExternalLink, Music, Image as ImageIcon, Video, Copy, Check } from 'lucide-react';

// Configuration (read from .env locally, or GitHub Actions secrets when deployed)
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
const API_KEY = import.meta.env.VITE_GEMINI_API_KEY || '';
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${API_KEY}`;

// Firebase Services
let app, db, auth;

// --- API Helpers ---

const generateContent = async (prompt, systemInstruction) => {
    const payload = {
        contents: [{ parts: [{ text: prompt }] }],
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: { responseMimeType: "application/json" }
    };

    let attempt = 0;
    while (attempt < 3) {
        try {
            const response = await fetch(API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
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

// --- Helper: RichContentRenderer ---
const RichContentRenderer = ({ text }) => {
    if (!text) return null;

    const parseFormatting = (str) => {
        const parts = str.split(/(\*\*.*?\*\*|\*.*?\*|==.*?==)/g);

        return parts.map((part, index) => {
            if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
                return <strong key={index} className="font-bold text-yellow-300 drop-shadow-sm" style={{ fontWeight: 'bold' }}>{part.slice(2, -2)}</strong>;
            }
            if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
                return <em key={index} className="italic text-teal-300" style={{ fontStyle: 'italic' }}>{part.slice(1, -1)}</em>;
            }
            if (part.startsWith('==') && part.endsWith('==') && part.length > 4) {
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

const TeacherLessonItem = ({ lesson, onEdit, onTranslate, isLoading, userId, showMessage }) => {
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

                    <div className="flex items-center mt-2 space-x-4 text-xs">
                        {lesson.translations && (
                            <span className="text-green-400 flex items-center">
                                <Zap className="w-3 h-3 mr-1" /> Translated
                            </span>
                        )}
                        <span className="text-blue-300 flex items-center">
                            <CheckCircle className="w-3 h-3 mr-1" />
                            Read: {lesson.completedBy ? lesson.completedBy.length : 0}
                        </span>
                    </div>
                </div>
                <div className="flex space-x-2 flex-shrink-0">
                    <button
                        onClick={() => setShowContent(!showContent)}
                        className={`p-2 rounded hover:bg-gray-600 transition ${showContent ? 'bg-gray-600' : 'bg-gray-700'}`}
                        title={showContent ? "Hide Content" : "Show Content"}
                    >
                        {showContent ? <EyeOff className="w-4 h-4 text-white" /> : <Eye className="w-4 h-4 text-white" />}
                    </button>
                    <button onClick={() => onTranslate(lesson)} className="p-2 bg-blue-600 rounded hover:bg-blue-700 transition" title="Translate" disabled={isLoading}><Zap className="w-4 h-4 text-white" /></button>
                    <button onClick={() => onEdit(lesson)} className="p-2 bg-yellow-600 rounded hover:bg-yellow-700 transition" title="Edit" disabled={isLoading}><Edit2 className="w-4 h-4 text-white" /></button>
                </div>
            </div>

            <button onClick={() => setShowQA(!showQA)} className={`text-sm flex items-center self-start px-3 py-1 rounded transition ${unansweredCount > 0 ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30' : 'text-gray-400 hover:text-white'}`}>
                <MessageCircle className="w-4 h-4 mr-1" />
                {showQA ? 'Hide' : 'Show'} Q&A
                {unansweredCount > 0 && <span className="ml-1 font-bold">({unansweredCount})</span>}
            </button>

            {showQA && <QAList lessonId={lesson.id} isTeacher={true} isLoading={isLoading} userId={userId} showMessage={showMessage} />}
        </div>
    );
};

const HiddenLessonItem = ({ lesson, onToggleHide, translationTarget }) => {
    let displayTitle = lesson.title;
    if (lesson.translations) {
        displayTitle = translationTarget === 'Vietnamese' ? lesson.translations.vietnameseTitle : lesson.translations.englishTitle;
        if (!displayTitle) displayTitle = lesson.translations.englishTitle || lesson.translations.vietnameseTitle || lesson.title;
    }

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

const StudentLessonItem = ({ lesson, progress, translationTarget, onTranslate, onToggleHide, onMarkComplete, isLoading, userId, isTeacherView, showMessage }) => {
    const [showQA, setShowQA] = useState(false);
    const [hasNewReply, setHasNewReply] = useState(false);
    const contentRef = useRef(null);
    const [copied, setCopied] = useState(false);

    const isTranslated = lesson.translations && (translationTarget === 'Vietnamese' ? lesson.translations.vietnamese : lesson.translations.english);
    const title = isTranslated ? (translationTarget === 'Vietnamese' ? lesson.translations.vietnameseTitle : lesson.translations.englishTitle) : lesson.title;

    let contentToShow = "Translation pending...";
    let comparisonContent = null;
    let comparisonLabel = "(English)";
    let isInteractive = false;

    if (isTranslated) {
        contentToShow = translationTarget === 'Vietnamese' ? lesson.translations.vietnamese : lesson.translations.english;

        if (translationTarget === 'Vietnamese') {
            comparisonContent = lesson.translations.english;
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
        tempDiv.style.backgroundColor = '#ffffff';
        tempDiv.style.color = '#000000';
        tempDiv.style.whiteSpace = 'pre-wrap';

        const clonedNode = contentRef.current.cloneNode(true);

        // Clean up styles for Google Docs (light theme format)
        const allElements = clonedNode.querySelectorAll('*');
        allElements.forEach(el => {
            if (el.tagName === 'MARK') {
                el.style.backgroundColor = '#ffff00';
                el.style.color = '#000000';
            } else if (el.tagName === 'A') {
                el.style.color = '#1155cc';
                el.style.backgroundColor = 'transparent';
                el.style.textDecoration = 'underline';
            } else {
                el.style.color = '#000000';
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
        <div className="bg-gray-700 rounded-xl shadow-xl overflow-hidden border-t-4 border-purple-500 mb-6 transition hover:shadow-2xl">
            <div className="p-5">
                <div className="flex justify-between items-start mb-2">
                    <h3 className="text-2xl font-bold text-purple-300">{title}</h3>
                    <div className="flex space-x-2 items-center">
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
                            <div className="text-lg text-yellow-300 whitespace-pre-wrap leading-relaxed">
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
                </div>

                {showQA && (
                    <div className="mt-4 bg-gray-800 p-4 rounded text-sm shadow-inner">
                        <QAList lessonId={lesson.id} isTeacher={false} isLoading={isLoading} userId={userId} translationTarget={translationTarget} showMessage={showMessage} />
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

const QAList = ({ lessonId, isTeacher, isLoading, userId, translationTarget, showMessage }) => {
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

    const handleAsk = async () => {
        if (!newQuestion.trim() || isSubmitting) return;
        setIsSubmitting(true);
        try {
            const translated = await translateQuestionToBurmese(newQuestion, translationTarget || "mixed");
            await addDoc(collection(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId, 'questions'), {
                studentId: userId,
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
                 const translated = await translateQuestionToBurmese(newText, translationTarget || "mixed");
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

    return (
        <div className="space-y-4 mt-2">
            {questions.map(q => (
                <div key={q.id} className={`p-3 rounded border ${q.reply && !isTeacher ? 'border-green-500/50 bg-gray-800' : 'border-gray-600 bg-gray-800'}`}>

                    <div className="mb-3">
                        <div className="flex justify-between items-start">
                            <p className="text-xs text-gray-500 mb-1">Student Question:</p>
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
                                            <RichContentRenderer text={translationTarget === 'Vietnamese' ? q.reply.vietnamese : q.reply.english} />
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

const App = () => {
    const [isAuthReady, setIsAuthReady] = useState(false);
    const [userId, setUserId] = useState(null);
    const [teacherId, setTeacherId] = useState(null);
    const [lessons, setLessons] = useState([]);
    const [progress, setProgress] = useState({});
    const [currentRole, setCurrentRole] = useState('Student');
    const [translationTarget, setTranslationTarget] = useState('Vietnamese');
    const [isLoading, setIsLoading] = useState(false);
    const [editingLesson, setEditingLesson] = useState(null);
    const [newLessonTitle, setNewLessonTitle] = useState('');
    const [newLessonContent, setNewLessonContent] = useState('');
    const [message, setMessage] = useState('');
    const [showPasswordModal, setShowPasswordModal] = useState(false);
    const [teacherPassword, setTeacherPassword] = useState('');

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

        // Fetch Teacher Role
        const roleRef = doc(db, 'artifacts', appId, 'public', 'data', 'settings', 'roles');
        onSnapshot(roleRef, (snap) => {
            if (snap.exists()) {
                const tid = snap.data().teacherId;
                setTeacherId(tid);
                // Auto switch role if the user logging in is indeed the teacher
                if (userId === tid && currentRole !== 'Teacher') {
                    setCurrentRole('Teacher');
                }
            } else {
                // Do NOT assign automatically. Wait for user to claim.
                setTeacherId(null);
            }
        });

        // Fetch Lessons
        const q = query(collection(db, 'artifacts', appId, 'public', 'data', 'lessons'));
        onSnapshot(q, (snap) => {
            setLessons(snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a,b) => a.timestamp?.toDate() - b.timestamp?.toDate()));
        });

        // Fetch Progress
        onSnapshot(doc(db, 'artifacts', appId, 'users', userId, 'progress', 'hiddenLessons'), (snap) => {
            setProgress(snap.exists() ? snap.data() : {});
        });
    }, [isAuthReady, userId]);

    const isTeacher = userId && userId === teacherId;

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
                    translations: null,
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
                timestamp: serverTimestamp(),
                userId,
                translations: null,
                completedBy: editingLesson ? (editingLesson.completedBy || []) : []
            };
            const ref = editingLesson
                ? doc(db, 'artifacts', appId, 'public', 'data', 'lessons', editingLesson.id)
                : doc(collection(db, 'artifacts', appId, 'public', 'data', 'lessons'));

            await setDoc(ref, data, { merge: true });
            setNewLessonTitle(''); setNewLessonContent(''); setEditingLesson(null);
            showMessage("Lesson saved successfully.");
        } catch (e) { console.error(e); showMessage(e.message); }
        finally { setIsLoading(false); }
    };

    const handleTranslate = async (lesson) => {
        setIsLoading(true);
        showMessage("Translating...");
        try {
            const res = await translateLesson(lesson.title, lesson.burmeseContent);
            await setDoc(doc(db, 'artifacts', appId, 'public', 'data', 'lessons', lesson.id), { translations: res }, { merge: true });
            showMessage("Translation complete.");
        } catch (e) { showMessage(e.message); }
        finally { setIsLoading(false); }
    };

    const handleMarkComplete = async (lessonId) => {
        if(!userId) return;
        try {
            await updateDoc(doc(db, 'artifacts', appId, 'public', 'data', 'lessons', lessonId), {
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
        setNewLessonTitle(l.title);
        setNewLessonContent(l.burmeseContent);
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
                    completedBy: lesson.completedBy || [],
                    timestamp: lesson.timestamp?.toMillis() || null,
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

                for (const item of importedData) {
                    if (item.title && item.burmeseContent) {
                        const lessonData = {
                            title: item.title,
                            burmeseContent: item.burmeseContent,
                            translations: item.translations || null,
                            completedBy: item.completedBy || [],
                            timestamp: item.timestamp ? new Date(item.timestamp) : serverTimestamp(),
                            userId: userId
                        };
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

    return (
        <div className="min-h-screen bg-gray-900 text-white font-sans p-4 sm:p-8 relative">

            {/* Global Sticky Loading Indicator */}
            {isLoading && (
                <div className="fixed bottom-6 right-6 bg-teal-900/90 border border-teal-500 text-teal-100 px-5 py-3 rounded-full shadow-[0_0_20px_rgba(20,184,166,0.4)] flex items-center space-x-3 z-50 backdrop-blur-sm animate-pulse">
                    <RotateCw className="w-5 h-5 animate-spin text-teal-400" />
                    <span className="font-bold text-sm tracking-wide">Processing...</span>
                </div>
            )}

            <div className="max-w-4xl mx-auto">
                <header className="mb-6 flex justify-between items-center bg-gray-800 p-4 rounded-xl shadow-lg border border-gray-700">
                   <div className="flex items-center space-x-2">
                        {isTeacher ? (
                            <button onClick={() => setCurrentRole(currentRole === 'Teacher' ? 'Student' : 'Teacher')} className={`px-4 py-2 font-bold rounded shadow-lg transform transition hover:scale-105 ${currentRole === 'Teacher' ? 'bg-purple-600 hover:bg-purple-700' : 'bg-teal-600 hover:bg-teal-700'}`}>
                                {currentRole === 'Teacher' ? 'Switch to Student' : 'Switch to Teacher'}
                            </button>
                        ) : (
                            <>
                                <span className="bg-gray-700 px-3 py-1 rounded text-gray-300 font-medium">Student</span>
                                {!teacherId && (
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

                        {/* Editor */}
                        <div className="bg-gray-800 p-6 rounded-xl shadow-xl border border-gray-700">
                            <h3 className="text-xl font-bold mb-4 text-teal-300">{editingLesson ? 'Edit Lesson' : 'Create New Lesson'}</h3>
                            <form onSubmit={handleSaveLesson} className="space-y-4">
                                <input value={newLessonTitle} onChange={e => setNewLessonTitle(e.target.value)} placeholder="Lesson Title (Burmese)" className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-teal-500 focus:outline-none" disabled={isLoading}/>
                                <textarea value={newLessonContent} onChange={e => setNewLessonContent(e.target.value)} placeholder="Lesson Content (Burmese) - or paste many lessons: <h3>Title 1</h3> text... <h3>Title 2</h3> text..." rows="10" className="w-full p-3 bg-gray-900 border border-gray-600 rounded text-white focus:border-teal-500 focus:outline-none" disabled={isLoading}/>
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
                        {/* List */}
                        <div className="space-y-4">
                            {lessons.map(l => (
                                <TeacherLessonItem
                                    key={l.id}
                                    lesson={l}
                                    onEdit={handleEdit}
                                    onTranslate={handleTranslate}
                                    isLoading={isLoading}
                                    userId={userId}
                                    showMessage={showMessage}
                                />
                            ))}
                        </div>
                    </div>
                ) : (
                    <div className="space-y-6">
                        <div className="flex space-x-2 bg-gray-800 p-2 rounded-lg inline-block shadow">
                            {['Vietnamese', 'English'].map(lang => (
                                <button key={lang} onClick={() => setTranslationTarget(lang)} className={`px-4 py-2 rounded transition font-medium ${translationTarget === lang ? 'bg-pink-600 shadow-md scale-105' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}>{lang}</button>
                            ))}
                        </div>

                        {/* Active and Hidden Lessons Rendered inline to maintain original order */}
                        {lessons.map(l => {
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
                                    translationTarget={translationTarget}
                                    onTranslate={handleTranslate}
                                    onToggleHide={handleToggleHide}
                                    onMarkComplete={handleMarkComplete}
                                    isLoading={isLoading}
                                    userId={userId}
                                    isTeacherView={isTeacher}
                                    showMessage={showMessage}
                                />
                            );
                        })}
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
        </div>
    );
};

export default App;
