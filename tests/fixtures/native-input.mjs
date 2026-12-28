import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin });
const mode = process.argv[2] ?? 'legacy';
const requests = [];
const questions = new Map();
const snapshots = [];
let holdState = false;
let refuseState = false;
let holdClientInfo = false;
let heldClientInfo;
let answeredUiRequests;
let answerBehavior;
let held;
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const reply = (command, data, error) => emit({
  type: 'response', id: command.id, command: command.type, success: !error, data, error,
});
input.on('line', line => {
  let command = JSON.parse(line);
  switch (command.type) {
    case 'qa_snapshot':
      questions.clear();
      for (const question of command.questions) questions.set(question.id, question);
      answeredUiRequests = command.answeredUiRequests;
      return reply(command);
    case 'qa_emit':
      for (const frame of command.frames) {
        if (frame.type === 'extension_ui_request' && frame.method === 'question') questions.set(frame.id, frame);
        if (frame.type === 'question_resolved') questions.delete(frame.id);
        if (frame.type === 'question_updated' && questions.has(frame.id)) {
          Object.assign(questions.get(frame.id), { deadlineAtMs: frame.deadlineAtMs, remainingMs: frame.remainingMs });
        }
        emit(frame);
      }
      return reply(command);
    case 'qa_hold_state':
      holdState = true;
      return reply(command);
    case 'qa_release_state':
      emit(snapshots.shift());
      return reply(command);
    case 'qa_refuse_state':
      refuseState = true;
      return reply(command);
    case 'qa_hold_client_info':
      holdClientInfo = true;
      return reply(command);
    case 'qa_release_client_info':
      reply(heldClientInfo);
      return reply(command);
    case 'qa_answer_behavior':
      answerBehavior = command.behavior;
      return reply(command);
    case 'qa_requests':
      return reply(command, requests);
    case 'get_protocol_info':
      requests.push(command);
      if (mode === 'silent-legacy') return;
      if (mode === 'legacy') return reply(command, undefined, 'unknown_command');
      return reply(command, { capabilities: mode === 'person' ? ['person_inputs'] :
        ['question', 'person_inputs', ...(mode === 'classic' ? ['ui_answer_ledger'] : [])] });
    case 'set_client_info':
      requests.push(command);
      if (holdClientInfo) {
        heldClientInfo = command;
        holdClientInfo = false;
        process.stderr.write('QA_CLIENT_INFO_HELD\n');
        return;
      }
      return reply(command);
    case 'get_state': {
      requests.push(command);
      if (refuseState || mode === 'legacy') return reply(command, undefined, 'unknown_command');
      const data = mode === 'person' ? {} : { pendingQuestions: [...questions.values()], answeredUiRequests };
      const state = { type: 'response', id: command.id, command: command.type, success: true, data };
      if (!holdState) return emit(state);
      holdState = false;
      snapshots.push(structuredClone(state));
      process.stderr.write('QA_STATE_HELD\n');
      return;
    }
    case 'extension_ui_response': {
      requests.push(command);
      if (answerBehavior === 'silent') return;
      if (answerBehavior === 'exit') return process.exit(0);
      if (answerBehavior === 'refused') return reply(command, undefined, 'question_incomplete');
      if (answerBehavior === 'lost-race') {
        questions.delete(command.uiRequestId);
        return reply(command, undefined, 'unknown_extension_ui_request');
      }
      const question = questions.get(command.uiRequestId);
      if (!question) return;
      questions.delete(command.uiRequestId);
      emit({ type: 'question_resolved', id: command.uiRequestId, requestId: question.requestId,
        outcome: command.cancelled ? 'cancelled' : command.comment ? 'comment-submitted' : 'answered' });
      return reply(command);
    }
  }
  if (command.message === 'compact') {
    held = command;
    process.stderr.write('QA_COMPACTING\n');
    return;
  }
  if (command.type === 'qa_release') command = held;
  if (command.message === 'exit') {
    process.exit(0);
  }
  process.stdout.write('{native extension diagnostic}\n');
  // A large native event is not another Tau event or part of its RPC response.
  process.stdout.write('{"type":"message_update","data":"');
  process.stdout.write('x'.repeat(2 * 1024 * 1024));
  process.stdout.write('"}\n');
  if (command.message === 'nested-first') {
    process.stdout.write(JSON.stringify({
      data: { type: 'nested-prompt' }, type: 'response', id: command.id, success: true,
    }) + '\n', () => process.exit(0));
    return;
  }
  const response = JSON.stringify({ type: 'response', id: command.id, command: command.type,
    success: command.message !== 'reject', data: command });
  const split = response.indexOf('"response"') + 4;
  process.stdout.write(response.slice(0, split));
  process.stdout.write(response.slice(split) + '\n');
});
