import {
  Card,
  CardContent,
  CardFooter,
} from '@nestjs-monorepo/ui/components/card';
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from '@nestjs-monorepo/ui/components/questionnaire';
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import { MessageCircleQuestionIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface AskUserOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  id: string;
  prompt: string;
  description?: string;
  multiple?: boolean;
  allowCustom?: boolean;
  options: AskUserOption[];
}

export function parseAskUserQuestions(
  value: unknown,
): AskUserQuestion[] | null {
  if (!value || typeof value !== 'object') return null;
  const raw = (value as { questions?: unknown }).questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: AskUserQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const q = item as Record<string, unknown>;
    if (
      typeof q.id !== 'string' ||
      typeof q.prompt !== 'string' ||
      !Array.isArray(q.options) ||
      q.options.length < 1
    ) {
      return null;
    }
    const options: AskUserOption[] = [];
    for (const opt of q.options) {
      if (!opt || typeof opt !== 'object') return null;
      const o = opt as Record<string, unknown>;
      if (typeof o.id !== 'string' || typeof o.label !== 'string') return null;
      options.push({
        id: o.id,
        label: o.label,
        ...(typeof o.description === 'string' && o.description
          ? { description: o.description }
          : {}),
      });
    }
    questions.push({
      id: q.id,
      prompt: q.prompt,
      ...(typeof q.description === 'string' && q.description
        ? { description: q.description }
        : {}),
      multiple: q.multiple === true,
      allowCustom: q.allowCustom !== false,
      options,
    });
  }
  return questions;
}

export function AskUserQuestionnaire({
  questions,
  interactive,
  disabled,
  onAnswer,
}: {
  questions: AskUserQuestion[];
  interactive: boolean;
  disabled: boolean;
  onAnswer: (answer: string) => void;
}) {
  const { t } = useTranslation('ai');

  if (!interactive) {
    return (
      <Trace>
        {questions.map((q) => (
          <TraceLine key={q.id}>
            <TraceIcon>
              <MessageCircleQuestionIcon />
            </TraceIcon>
            <TraceTitle>
              {t('assistant.questionnaire.asked', { prompt: q.prompt })}
            </TraceTitle>
          </TraceLine>
        ))}
      </Trace>
    );
  }

  const items = questions.map((q) => ({
    name: q.id,
    required: true,
    choices: q.options.map((opt) => ({ value: opt.id })),
  }));

  return (
    <Card size="sm" className="w-full">
      <Questionnaire
        defaultItem={questions[0]!.id}
        items={items}
        shortcuts="numbers"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled) return;
          const formData = new FormData(event.currentTarget);
          const lines: string[] = [];
          for (const q of questions) {
            const labelById = new Map(q.options.map((o) => [o.id, o.label]));
            const chosen = formData
              .getAll(q.id)
              .map((v) => (typeof v === 'string' ? v.trim() : ''))
              .filter(Boolean)
              .map((v) => labelById.get(v) ?? v);
            if (chosen.length === 0) continue;
            const joined = chosen.join(', ');
            lines.push(
              questions.length === 1 ? joined : `${q.prompt}: ${joined}`,
            );
          }
          const response = lines.join('\n').trim();
          if (response) {
            onAnswer(response);
          }
        }}
      >
        <CardContent className="flex flex-col gap-3 pt-4">
          {questions.length > 1 && <QuestionnaireProgress />}
          {questions.map((q) => (
            <QuestionnaireItem
              key={q.id}
              name={q.id}
              multiple={q.multiple}
              required
              disabled={disabled}
            >
              <QuestionnaireTitle>{q.prompt}</QuestionnaireTitle>
              {q.description && (
                <QuestionnaireDescription>
                  {q.description}
                </QuestionnaireDescription>
              )}
              <QuestionnaireChoices>
                {q.options.map((opt) => (
                  <QuestionnaireChoice key={opt.id} value={opt.id}>
                    <span className="font-medium">{opt.label}</span>
                    {opt.description && (
                      <QuestionnaireChoiceDescription>
                        {opt.description}
                      </QuestionnaireChoiceDescription>
                    )}
                  </QuestionnaireChoice>
                ))}
                {q.allowCustom && (
                  <QuestionnaireInput
                    aria-label={t('assistant.questionnaire.otherPlaceholder')}
                    placeholder={t('assistant.questionnaire.otherPlaceholder')}
                  />
                )}
              </QuestionnaireChoices>
              <QuestionnaireError />
            </QuestionnaireItem>
          ))}
        </CardContent>
        <CardFooter>
          <QuestionnaireActions>
            {questions.length > 1 && (
              <QuestionnairePrevious size="sm">
                {t('assistant.questionnaire.previous')}
              </QuestionnairePrevious>
            )}
            {questions.length > 1 && (
              <QuestionnaireSkip size="sm">
                {t('assistant.questionnaire.skip')}
              </QuestionnaireSkip>
            )}
            {questions.length > 1 && (
              <QuestionnaireNext size="sm">
                {t('assistant.questionnaire.next')}
              </QuestionnaireNext>
            )}
            <QuestionnaireSubmit size="sm" disabled={disabled}>
              {t('assistant.questionnaire.submit')}
            </QuestionnaireSubmit>
          </QuestionnaireActions>
        </CardFooter>
      </Questionnaire>
    </Card>
  );
}
