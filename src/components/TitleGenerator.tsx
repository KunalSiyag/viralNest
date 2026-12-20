import React, { useState } from 'react';
import { Copy, Check, FileText, Hash, RefreshCw, ListChecks } from 'lucide-react';
import { TEMPLATE_CATEGORIES, pinTemplates, titleSetCount, type PinTemplates } from '../lib/pin-seo-templates';

export default function TitleGenerator() {
  const [keyword, setKeyword] = useState('');
  const [category, setCategory] = useState<string>('General');
  const [copiedIndex, setCopiedIndex] = useState<string | null>(null);
  const [result, setResult] = useState<PinTemplates | null>(null);
  const [shownKeyword, setShownKeyword] = useState('');
  const [titleSet, setTitleSet] = useState(0);

  const handleGenerate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyword.trim()) return;
    setTitleSet(0);
    setShownKeyword(keyword.trim());
    setResult(pinTemplates(keyword, category, 0));
  };

  const showOtherTitles = () => {
    const next = titleSet + 1;
    setTitleSet(next);
    setResult(pinTemplates(shownKeyword, category, next));
  };

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedIndex(id);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  return (
    <div className="w-full max-w-4xl mx-auto my-8">
      {/* Generator Form */}
      <form
        onSubmit={handleGenerate}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-xl relative overflow-hidden"
      >
        <div className="flex items-start gap-3 min-w-0 mb-6">
          <div className="shrink-0 p-2.5 rounded-2xl bg-red-100 dark:bg-red-950/60 text-rose-700 dark:text-rose-300">
            <ListChecks className="w-6 h-6" />
          </div>
          <div>
            <h2 className="t-display text-3xl leading-none text-slate-900 dark:text-white">
              Pin Title &amp; Hashtag Templates
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Fixed templates filled in with your keyword. Replace the [brackets] with your own details before you post.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
          <div className="sm:col-span-2">
            <label htmlFor="seo-topic-keyword-input" className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Topic or Keyword
            </label>
            <input
              id="seo-topic-keyword-input"
              name="keyword"
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="e.g. Cyberpunk Jacket, High Protein Smoothies, Vintage Desk Setup"
              className="w-full px-4 py-3 rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#C8281A] text-base"
              required
              spellCheck={false}
              aria-label="Topic or Keyword"
            />
          </div>

          <div>
            <label htmlFor="seo-niche-category-select" className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Niche Category
            </label>
            <select
              id="seo-niche-category-select"
              name="category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="w-full px-4 py-3 rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#C8281A] text-base"
              aria-label="Niche Category"
            >
              {TEMPLATE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>

        <button
          type="submit"
          className="w-full py-4 px-6 rounded-2xl bg-slate-900 hover:bg-brand-600 text-white font-extrabold text-base sm:text-lg transition-colors flex items-center justify-center gap-2 touch-manipulation focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#C8281A]"
        >
          <ListChecks className="w-5 h-5" aria-hidden="true" />
          <span>Fill In Title &amp; Description Templates</span>
        </button>
      </form>

      {/* Generated Results */}
      {result && (
        <div className="mt-8 space-y-8 animate-fadeIn">
          {/* Action Bar */}
          <div className="flex items-center justify-between px-2">
            <div className="flex items-center gap-2">
              <span className="text-xs px-2.5 py-1 rounded-full font-bold uppercase bg-red-100 dark:bg-red-950 text-rose-700 dark:text-rose-300">
                Templates
              </span>
              <span className="text-sm font-semibold text-slate-500 dark:text-slate-400">
                Topic: <strong className="text-slate-900 dark:text-white">"{shownKeyword}"</strong>
              </span>
            </div>
            {titleSetCount(category) > 1 && (
              <button
                type="button"
                onClick={showOtherTitles}
                className="inline-flex items-center gap-1.5 text-xs font-extrabold text-rose-700 dark:text-rose-400 hover:underline"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Show Other Title Templates</span>
              </button>
            )}
          </div>

          {/* Titles Section */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-lg">
            <div className="flex items-center gap-2 mb-4 text-rose-600 dark:text-rose-400 font-bold">
              <FileText className="w-5 h-5" />
              <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">
                Pin Title Templates
              </h3>
            </div>
            <div className="space-y-3">
              {result.titles.map((title, i) => (
                <div
                  key={i}
                  className="flex items-center justify-between gap-4 p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 transition-all"
                >
                  <span className="font-semibold text-slate-800 dark:text-slate-200 text-sm sm:text-base">
                    {title}
                  </span>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(title, `title-${i}`)}
                    className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-400 transition-all shrink-0"
                    title="Copy Title"
                  >
                    {copiedIndex === `title-${i}` ? (
                       <Check className="w-4 h-4 text-emerald-500" />
                    ) : (
                      <Copy className="w-4 h-4" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Descriptions Section */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-lg">
            <div className="flex items-center gap-2 mb-4 text-rose-600 dark:text-rose-400 font-bold">
              <FileText className="w-5 h-5" />
              <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">
                Pin Description Templates
              </h3>
            </div>
            <div className="space-y-4">
              {result.descriptions.map((desc, i) => (
                <div
                  key={i}
                  className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                >
                  <p className="text-slate-700 dark:text-slate-300 text-sm sm:text-base leading-relaxed mb-3">
                    {desc}
                  </p>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(desc, `desc-${i}`)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-400 transition-all"
                  >
                    {copiedIndex === `desc-${i}` ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedIndex === `desc-${i}` ? 'Copied!' : 'Copy Description'}</span>
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Hashtags Section */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-lg">
            <div className="flex items-center justify-between gap-4 mb-4">
              <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400 font-bold">
                <Hash className="w-5 h-5" />
                <h3 className="text-lg font-extrabold text-slate-900 dark:text-white">
                  Hashtags From Your Keyword
                </h3>
              </div>
              <button
                type="button"
                onClick={() => copyToClipboard(result.hashtags.join(' '), 'all-tags')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#C8281A] text-white text-xs font-bold hover:bg-rose-600 transition-all shadow-xs"
              >
                {copiedIndex === 'all-tags' ? (
                  <Check className="w-3.5 h-3.5" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{copiedIndex === 'all-tags' ? 'Copied All!' : 'Copy All Hashtags'}</span>
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              {result.hashtags.map((tag, i) => (
                <span
                  key={i}
                  className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 text-sm font-semibold border border-slate-200 dark:border-slate-700"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
