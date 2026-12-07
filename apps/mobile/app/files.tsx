import * as DocumentPicker from "expo-document-picker";
import * as FS from "expo-file-system/legacy";
import { useState } from "react";
import { Alert, Linking, ScrollView, ToastAndroid, View } from "react-native";
import { useAction, usePoll } from "../src/hooks";
import { MaxWidth } from "../src/layout";
import { useSession } from "../src/session";
import { Btn, Card, Empty, ErrorText, T, fmtDay, fmtTime } from "../src/ui";

const size = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(1)} GB`);

/** Files between the phone and the desktop's Downloads folder, both ways. */
export default function Files() {
  const { client, c } = useSession();
  const files = usePoll(() => client!.downloads(), 10_000);
  const { busy, run } = useAction();
  const [sending, setSending] = useState<string | null>(null);

  const send = () =>
    run(async () => {
      const picked = await DocumentPicker.getDocumentAsync({ multiple: true });
      if (picked.canceled) return;
      try {
        for (const f of picked.assets) {
          setSending(`Sending ${f.name}…`);
          const { url, headers } = await client!.uploadTarget(f.name);
          // Uploads straight from storage, so a big video doesn't have to fit in memory.
          const r = await FS.createUploadTask(url, f.uri, { httpMethod: "PUT", headers }, (p) => {
            if (p.totalBytesExpectedToSend > 0) setSending(`Sending ${f.name}: ${Math.round((100 * p.totalBytesSent) / p.totalBytesExpectedToSend)}%`);
          }).uploadAsync();
          if (r?.status !== 200) {
            let why = "Update the machine first, or try again.";
            try {
              why = (JSON.parse(r?.body ?? "") as { error?: string }).error ?? why;
            } catch {
              /* not our answer */
            }
            throw new Error(`${f.name} wasn't sent. ${why}`);
          }
        }
        ToastAndroid.show("Sent. It's in Downloads on the desktop.", ToastAndroid.LONG);
      } finally {
        setSending(null);
        // The picker made copies for us.
        for (const f of picked.assets) void FS.deleteAsync(f.uri, { idempotent: true }).catch(() => undefined);
        void files.reload();
      }
    });

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
      <MaxWidth>
        <T v="sub">Send files to the machine, or save files from it on your phone. Both use the Downloads folder on the desktop.</T>
        <Btn icon="plus" label={sending ? "Sending…" : "Send a file to the machine"} busy={busy} onPress={send} />
        {sending && <T v="sub">{sending}</T>}
        <ErrorText text={files.error} />
        {files.data?.length === 0 && <Empty text="The Downloads folder is empty. Files you send, and files you download in Chrome on the desktop, appear here." />}
        {files.data?.map((f) => (
          <Card key={f.name} style={{ gap: 8 }}>
            <T numberOfLines={2}>{f.name}</T>
            <T v="sub">
              {size(f.bytes)} · {fmtDay(f.modifiedAt)} {fmtTime(f.modifiedAt)}
            </T>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Btn style={{ flex: 1 }} small kind="secondary" label="Save to phone" disabled={busy} onPress={() => run(async () => Linking.openURL(await client!.downloadLink(f.name)))} />
              <Btn
                small
                kind="ghost"
                label="Delete"
                disabled={busy}
                onPress={() =>
                  Alert.alert("Delete from the machine?", f.name, [
                    { text: "Keep", style: "cancel" },
                    { text: "Delete", style: "destructive", onPress: () => void run(async () => (await client!.deleteDownload(f.name), files.reload())) },
                  ])
                }
              />
            </View>
          </Card>
        ))}
      </MaxWidth>
    </ScrollView>
  );
}
