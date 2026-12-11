import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FileText, Library, Loader2, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input, Label } from '../components/ui/input';
import { ConfirmDialog } from '../components/confirm-dialog';
import {
  createKnowledgeBase, deleteDocument, deleteKnowledgeBase, listDocuments,
  listKnowledgeBases, reprocessDocument, uploadDocument,
} from '../lib/api';
import { errorMessage, formatDateTime } from '../lib/format';
import type { KnowledgeBase, KnowledgeDocument } from '../lib/types';

const STATUS_VARIANT: Record<KnowledgeDocument['status'], 'default' | 'warning' | 'destructive' | 'secondary'> = {
  pending: 'secondary',
  processing: 'warning',
  completed: 'default',
  failed: 'destructive',
};

/** Knowledge (RAG): create knowledge bases, upload PDF/TXT/DOCX, watch
 *  processing status, reprocess or delete. Link a knowledge base to an
 *  agent from the agent form. */
export function KnowledgePage() {
  const [bases, setBases] = useState<KnowledgeBase[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([]);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeBase | null>(null);
  const [deleting, setDeleting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadBases = useCallback(async () => {
    try {
      const result = await listKnowledgeBases();
      setBases(result.items);
      setSelectedId((current) => current ?? result.items[0]?.id ?? null);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not load knowledge bases.'));
    }
  }, []);

  const loadDocuments = useCallback(async (kbId: string) => {
    try {
      const result = await listDocuments(kbId);
      setDocuments(result.items);
      setDocsError(null);
    } catch (cause) {
      setDocsError(errorMessage(cause, 'Could not load documents.'));
    }
  }, []);

  useEffect(() => { void loadBases(); }, [loadBases]);
  useEffect(() => {
    if (selectedId) void loadDocuments(selectedId);
  }, [selectedId, loadDocuments]);

  // Poll while any document is still being processed.
  const hasActive = documents.some((d) => d.status === 'pending' || d.status === 'processing');
  useEffect(() => {
    if (!selectedId || !hasActive) return;
    const timer = setInterval(() => { void loadDocuments(selectedId); void loadBases(); }, 2500);
    return () => clearInterval(timer);
  }, [selectedId, hasActive, loadDocuments, loadBases]);

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const kb = await createKnowledgeBase({ name: name.trim(), description: description.trim() });
      setName(''); setDescription('');
      await loadBases();
      setSelectedId(kb.id);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not create the knowledge base.'));
    } finally {
      setCreating(false);
    }
  };

  const onUpload = async (file: File | undefined) => {
    if (!file || !selectedId) return;
    setUploading(true);
    setUploadError(null);
    try {
      await uploadDocument(selectedId, file);
      await loadDocuments(selectedId);
      await loadBases();
    } catch (cause) {
      setUploadError(errorMessage(cause, 'Upload failed.'));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const selected = bases?.find((b) => b.id === selectedId) ?? null;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <header className="space-y-2">
        <h1 className="flex items-center gap-3 text-2xl font-bold tracking-tight sm:text-3xl">
          <Library className="size-7 text-primary" aria-hidden /> Knowledge (RAG)
        </h1>
        <p className="text-base text-muted-foreground">
          Upload PDF, TXT or DOCX files. They are extracted, chunked and embedded;
          link a knowledge base to an agent and its answers cite the source files.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Create knowledge base</CardTitle>
          <CardDescription>Scoped to your organization. Other organizations can never see it.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void onCreate(e)} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
            <div className="space-y-1.5">
              <Label htmlFor="kb-name">Name</Label>
              <Input id="kb-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Product docs" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="kb-description">Description</Label>
              <Input id="kb-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is in here?" />
            </div>
            <div className="flex items-end">
              <Button type="submit" disabled={creating || !name.trim()}>
                {creating ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
                Create
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {bases === null && !error && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading knowledge bases…
        </p>
      )}
      {bases !== null && bases.length === 0 && (
        <p className="text-sm text-muted-foreground">No knowledge bases yet. Create one above to start uploading documents.</p>
      )}

      {bases !== null && bases.length > 0 && (
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Knowledge bases">
          {bases.map((kb) => (
            <Button
              key={kb.id}
              type="button"
              variant={kb.id === selectedId ? 'default' : 'outline'}
              size="sm"
              onClick={() => setSelectedId(kb.id)}
              aria-pressed={kb.id === selectedId}
            >
              {kb.name} ({kb.documentCount})
            </Button>
          ))}
        </div>
      )}

      {selected && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <CardTitle>{selected.name}</CardTitle>
                <CardDescription>{selected.description || 'No description.'}</CardDescription>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => setDeleteTarget(selected)}>
                <Trash2 aria-hidden /> Delete knowledge base
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={fileRef}
                type="file"
                accept=".pdf,.txt,.docx"
                className="sr-only"
                aria-label="Choose a PDF, TXT or DOCX file"
                onChange={(e) => void onUpload(e.target.files?.[0])}
              />
              <Button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
                {uploading ? <Loader2 className="animate-spin" aria-hidden /> : <Upload aria-hidden />}
                Upload document
              </Button>
              <span className="text-xs text-muted-foreground">PDF, TXT or DOCX. Processing runs in the background.</span>
            </div>
            {uploadError && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {uploadError}
              </p>
            )}
            {docsError && <p role="alert" className="text-sm text-destructive">{docsError}</p>}
            {documents.length === 0 && !docsError && (
              <p className="text-sm text-muted-foreground">No documents yet in this knowledge base.</p>
            )}
            <ul className="space-y-2">
              {documents.map((doc) => (
                <li key={doc.id} className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2.5">
                  <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{doc.filename}</p>
                    <p className="text-xs text-muted-foreground">
                      {(doc.sizeBytes / 1024).toFixed(1)} KB · {doc.chunkCount} chunks · {formatDateTime(doc.createdAt)}
                      {doc.error ? ` · ${doc.error}` : ''}
                    </p>
                  </div>
                  <Badge variant={STATUS_VARIANT[doc.status]}>{doc.status}</Badge>
                  {(doc.status === 'failed' || doc.status === 'completed') && (
                    <Button
                      type="button" variant="outline" size="sm"
                      onClick={() => void reprocessDocument(selected.id, doc.id).then(() => loadDocuments(selected.id))}
                    >
                      <RefreshCw aria-hidden /> Reprocess
                    </Button>
                  )}
                  <Button
                    type="button" variant="outline" size="sm"
                    aria-label={`Delete ${doc.filename}`}
                    onClick={() => void deleteDocument(selected.id, doc.id).then(() => { void loadDocuments(selected.id); void loadBases(); })}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title="Delete this knowledge base?"
          description={`“${deleteTarget.name}” and all of its documents and chunks will be permanently deleted.`}
          confirmLabel="Delete knowledge base"
          busy={deleting}
          error={null}
          onConfirm={() => {
            setDeleting(true);
            void deleteKnowledgeBase(deleteTarget.id)
              .then(async () => {
                setDeleteTarget(null);
                setSelectedId(null);
                await loadBases();
              })
              .catch((cause: unknown) => setError(errorMessage(cause, 'Could not delete.')))
              .finally(() => setDeleting(false));
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
