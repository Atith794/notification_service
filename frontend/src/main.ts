import './styles.css';
import { createRealtimeSession } from './client.js';

// Optional bridge provided by your existing application's auth SDK.
declare global { interface Window { applicationAuth?: { getAccessToken: (options: { forceRefresh: boolean }) => Promise<string> } } }
const form = document.querySelector<HTMLFormElement>('#session-form')!;
const tokenInput = document.querySelector<HTMLTextAreaElement>('#token')!;
const inbox = document.querySelector<HTMLUListElement>('#inbox')!;
const more = document.querySelector<HTMLButtonElement>('#more')!;
const errorLabel = document.querySelector<HTMLElement>('#error')!;
let session: ReturnType<typeof createRealtimeSession> | undefined;

form.addEventListener('submit', event => {
  event.preventDefault();
  errorLabel.textContent = '';
  const token = tokenInput.value.trim();
  if (!token) return;
  if (session) { session.updateToken(token); tokenInput.value = ''; return; }
  session = createRealtimeSession({
    applicationUrl: import.meta.env.VITE_APPLICATION_URL ?? 'http://localhost:3000',
    notificationUrl: import.meta.env.VITE_NOTIFICATION_URL ?? 'http://localhost:4000',
    initialToken: token,
    getFreshAccessToken: window.applicationAuth ? () => window.applicationAuth!.getAccessToken({ forceRefresh: true }) : undefined,
    onStatus: message => { document.querySelector('#connection')!.textContent = message; },
    onApplicationStatus: message => { document.querySelector('#app-status')!.textContent = message; },
    onError: message => { errorLabel.textContent = message; },
    onChange: snapshot => {
      document.querySelector('#unread')!.textContent = `Unread: ${snapshot.unreadCount}`;
      more.hidden = !snapshot.hasMore;
      inbox.replaceChildren(...snapshot.items.map(item => {
        const row = document.createElement('li');
        row.dataset.id = item.id;
        const title = document.createElement('strong'); title.textContent = item.title;
        const message = document.createElement('p'); message.textContent = item.message;
        const status = document.createElement('small');
        status.textContent = `${item.type} · ${item.is_sent ? 'Receipt confirmed' : 'Awaiting receipt'} · ${item.is_viewed ? 'Viewed' : 'Unread'}`;
        const button = document.createElement('button');
        button.textContent = 'Mark as viewed'; button.disabled = item.is_viewed;
        button.addEventListener('click', () => {
          void session?.markViewed(item.id).catch(error => { errorLabel.textContent = error.message; });
        });
        row.append(title, message, status, button);
        return row;
      }));
    },
  });
  tokenInput.value = ''; // Keep access tokens in memory, never in localStorage or query parameters.
});
document.querySelector('#disconnect')!.addEventListener('click', () => {
  session?.dispose(); session = undefined;
  inbox.replaceChildren(); more.hidden = true;
  document.querySelector('#unread')!.textContent = 'Unread: 0';
  document.querySelector('#connection')!.textContent = 'Disconnected';
  document.querySelector('#app-status')!.textContent = 'Application socket: disconnected';
});
more.addEventListener('click', () => { void session?.loadMore(); });
window.addEventListener('beforeunload', () => session?.dispose());
if (import.meta.hot) import.meta.hot.dispose(() => session?.dispose());
