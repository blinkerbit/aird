// Search results. Inside files: one card per file, in the order hits came,
// each hit a line with what matched marked; cards fold. File names: one row
// per file. Long results show in pages, so a big search can't freeze the page.
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { Mode } from '../data/query';
import { fileUrl, pieces, splitPath } from '../data/query';
import type { FileHits, Hit } from '../data/run';

const HITS_PAGE = 20;
const FILES_PAGE = 200;

function Marked({ line, text, caseless }: Readonly<{ line: string; text: string; caseless: boolean }>) {
  return (
    <>
      {pieces(line, text, caseless).map((piece, index) => (piece.hit ? <mark key={index}>{piece.text}</mark> : piece.text))}
    </>
  );
}

function Where({ path }: Readonly<{ path: string }>) {
  const [folder, name] = splitPath(path);
  return (
    <span class="search-where">
      <a class="search-name" href={fileUrl(path)}>
        {name}
      </a>
      {folder ? (
        <a class="search-folder" href={fileUrl(folder, true)} title={t('search.results.openFolder', { folder })}>
          {folder}
        </a>
      ) : null}
    </span>
  );
}

function HitRow({ hit, text }: Readonly<{ hit: Hit; text: string }>) {
  return (
    <li class="search-hit">
      <span class="search-line" aria-label={t('search.results.line', { line: hit.line })}>
        {hit.line}
      </span>
      <code class="search-text">
        <Marked line={hit.content} text={text} caseless={false} />
      </code>
    </li>
  );
}

function FileCard({ file, text, open, onToggle }: Readonly<{ file: FileHits; text: string; open: boolean; onToggle: () => void }>) {
  const [shown, setShown] = useState(HITS_PAGE);
  const more = file.hits.length - shown;
  return (
    <li class="search-file">
      <div class="search-file-head">
        <IconButton icon={open ? 'chevron-down' : 'chevron-right'} label={open ? t('search.results.fold') : t('search.results.unfold')} aria-expanded={open} onClick={onToggle} />
        <Icon name="file-text" size={16} class="search-file-icon" />
        <Where path={file.path} />
        <span class="search-count">{t('search.results.hits', { count: file.hits.length })}</span>
      </div>
      {open ? (
        <ul class="search-hits">
          {file.hits.slice(0, shown).map((hit, index) => (
            <HitRow key={index} hit={hit} text={text} />
          ))}
          {more > 0 ? (
            <li>
              <Button variant="ghost" size="sm" onClick={() => setShown(shown + HITS_PAGE * 5)}>
                {t('search.results.moreHits', { count: more })}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

export function Results({ files, mode, text }: Readonly<{ files: readonly FileHits[]; mode: Mode; text: string }>) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(FILES_PAGE);
  const visible = files.slice(0, shown);
  const more = files.length - shown;
  const toggle = (path: string) => {
    const next = new Set(folded);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setFolded(next);
  };
  const allFolded = files.length > 0 && files.every((file) => folded.has(file.path));
  return (
    <section class="search-results" aria-label={t('search.results.label')}>
      {mode === 'content' && files.length > 1 ? (
        <div class="search-results-tools">
          <Button variant="ghost" size="sm" icon={allFolded ? 'chevron-down' : 'chevron-right'} onClick={() => setFolded(allFolded ? new Set() : new Set(files.map((file) => file.path)))}>
            {allFolded ? t('search.results.unfoldAll') : t('search.results.foldAll')}
          </Button>
        </div>
      ) : null}
      {mode === 'filename' ? (
        <ul class="search-names">
          {visible.map((file) => (
            <li key={file.path} class="search-name-row">
              <Icon name="file-text" size={16} class="search-file-icon" />
              <Where path={file.path} />
            </li>
          ))}
        </ul>
      ) : (
        <ul class="search-files">
          {visible.map((file) => (
            <FileCard key={file.path} file={file} text={text} open={!folded.has(file.path)} onToggle={() => toggle(file.path)} />
          ))}
        </ul>
      )}
      {more > 0 ? (
        <Button variant="secondary" size="sm" onClick={() => setShown(shown + FILES_PAGE)}>
          {t('search.results.moreFiles', { count: more })}
        </Button>
      ) : null}
    </section>
  );
}
