import { useNavigate } from '@tanstack/react-router';
import { useState, type ReactElement } from 'react';
import { MAX_THREAD_SUBJECT_LENGTH } from '@ferrum-nexus/shared';
import { useCreateThread } from '../../hooks/useThreads';
import { characterLength, truncate } from '../../lib/format';
import { useToast } from '../../stores/toast';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { LabeledInput, LabeledTextarea } from '../ui/Input';

export interface StartThreadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Counterparty; omit to address the platform administrators. */
  recipientUserId?: string | null;
  apiId?: string | null;
  defaultSubject?: string;
  /** Copy describing who will receive the message. */
  recipientLabel?: string;
}

/** Opens a new conversation and navigates to it. */
export function StartThreadDialog({
  open,
  onOpenChange,
  recipientUserId = null,
  apiId = null,
  defaultSubject = '',
  recipientLabel,
}: StartThreadDialogProps): ReactElement {
  // A suggested subject is cut to fit, so one built from a long API name is
  // still one the server accepts.
  const fallbackSubject = truncate(defaultSubject || 'New conversation', MAX_THREAD_SUBJECT_LENGTH);
  const [subject, setSubject] = useState(fallbackSubject);
  const [body, setBody] = useState('');
  const createThread = useCreateThread();
  const navigate = useNavigate();
  const toast = useToast();

  const submit = (): void => {
    createThread.mutate(
      {
        subject: subject.trim() || fallbackSubject,
        body: body.trim(),
        recipient_user_id: recipientUserId,
        api_id: apiId,
      },
      {
        onSuccess: (response) => {
          toast.success('Message sent');
          onOpenChange(false);
          setBody('');
          void navigate({ to: '/messages/$threadId', params: { threadId: response.thread.id } });
        },
      },
    );
  };

  // Counted in code points, as the server counts it.
  const subjectLength = characterLength(subject.trim());
  const subjectTooLong = subjectLength > MAX_THREAD_SUBJECT_LENGTH;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Start a conversation"
      description={recipientLabel ? `This message goes to ${recipientLabel}.` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={createThread.isPending}
            disabled={body.trim().length === 0 || subjectTooLong}
            onClick={submit}
          >
            <Icon name="send" className="h-4 w-4" />
            Send
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <LabeledInput
          label="Subject"
          required
          hint="A short line describing what you need; it heads the conversation."
          placeholder={fallbackSubject}
          error={
            subjectTooLong
              ? `At most ${MAX_THREAD_SUBJECT_LENGTH} characters (${subjectLength} now).`
              : null
          }
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
        />
        <LabeledTextarea
          label="Message"
          required
          rows={6}
          hint="Include the API and environment you are asking about where it helps."
          placeholder="Write your message…"
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </div>
    </Dialog>
  );
}
