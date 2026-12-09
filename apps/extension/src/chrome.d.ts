/* The small part of the chrome.* extension API this extension uses
   (no @types/chrome dependency). */
declare namespace chrome {
  namespace runtime {
    const onInstalled: { addListener(cb: () => void): void };
    const onMessage: {
      addListener(cb: (msg: any, sender: unknown, reply: (r: any) => void) => boolean | void): void;
    };
    function sendMessage(msg: unknown): Promise<any>;
    const lastError: { message?: string } | undefined;
  }
  namespace storage {
    interface Area {
      get(keys: string | string[] | null): Promise<Record<string, any>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: Area;
    const session: Area;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
    }
    function query(q: { active: boolean; currentWindow: boolean }): Promise<Tab[]>;
    function update(id: number, props: { url: string }): Promise<Tab>;
  }
  namespace scripting {
    interface InjectionResult {
      result?: any;
    }
    function executeScript(opts: { target: { tabId: number }; files?: string[]; func?: (...args: any[]) => unknown; args?: unknown[] }): Promise<InjectionResult[]>;
  }
  namespace contextMenus {
    interface OnClickData {
      menuItemId: string | number;
      selectionText?: string;
      pageUrl?: string;
      frameUrl?: string;
    }
    function create(props: { id: string; title: string; contexts: string[] }): void;
    function removeAll(): Promise<void>;
    const onClicked: { addListener(cb: (info: OnClickData, tab?: chrome.tabs.Tab) => void): void };
  }
  namespace commands {
    const onCommand: { addListener(cb: (command: string, tab?: chrome.tabs.Tab) => void): void };
  }
  namespace action {
    function setBadgeText(d: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(d: { color: string; tabId?: number }): Promise<void>;
    function setTitle(d: { title: string; tabId?: number }): Promise<void>;
  }
}
