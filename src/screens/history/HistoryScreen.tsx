import React, { useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Icon from '../../components/Icon';
import { Colors, Spacing, BorderRadius, Typography, Shadow } from '../../theme';
import { useAppStore } from '../../store/useAppStore';
import { archiveNeedsReconnect } from '../../store/driveWorkflow';
import type { QueueItem, CsvProgress } from '../../store/useAppStore';
import type { HistoryScreenProps } from '../../navigation/types';

export default function HistoryScreen({ navigation }: HistoryScreenProps) {
  const queue = useAppStore(s => s.queue);
  const csvProgress = useAppStore(s => s.csvProgress);
  const reprintHistory = useAppStore(s => s.reprintHistory);
  const retryArchive = useAppStore(s => s.retryArchive);
  const reconnectAndRetryArchive = useAppStore(s => s.reconnectAndRetryArchive);
  const clearHistory = useAppStore(s => s.clearHistory);
  const [reconnecting, setReconnecting] = useState(false);

  const [tab, setTab] = useState<'receipts' | 'archives'>('receipts');

  const handleReconnect = async (driveFileId: string) => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      if (!(await reconnectAndRetryArchive(driveFileId))) {
        Alert.alert('Google Drive not reconnected', useAppStore.getState().driveError ?? 'Please try again.');
      }
    } finally {
      setReconnecting(false);
    }
  };

  const printedItems = queue.filter(q => q.status === 'PRINTED').reverse();

  const csvProgressList = Object.values(csvProgress).sort((a, b) => {
    // Show failed first, then pending, then archived
    const getOrder = (s: string) => s === 'FAILED' ? 0 : s === 'ARCHIVING' || s === 'PENDING' ? 1 : 2;
    return getOrder(a.archiveStatus) - getOrder(b.archiveStatus);
  });

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <View style={styles.headerArea}>
        <View style={styles.tabRow}>
          <Pressable
            style={[styles.tabBtn, tab === 'receipts' && styles.tabBtnActive]}
            onPress={() => setTab('receipts')}>
            <Text style={[styles.tabText, tab === 'receipts' && styles.tabTextActive]}>
              Printed ({printedItems.length})
            </Text>
          </Pressable>
          <Pressable
            style={[styles.tabBtn, tab === 'archives' && styles.tabBtnActive]}
            onPress={() => setTab('archives')}>
            <Text style={[styles.tabText, tab === 'archives' && styles.tabTextActive]}>
              Archives ({csvProgressList.length})
            </Text>
          </Pressable>
        </View>

        <Pressable
          style={({ pressed }) => [styles.clearBtn, pressed && styles.pressed]}
          onPress={clearHistory}>
          <Icon name="delete-outline" size={18} color={Colors.error} />
          <Text style={styles.clearBtnText}>Clear History</Text>
        </Pressable>
      </View>

      {tab === 'receipts' ? (
        <FlatList
          data={printedItems}
          keyExtractor={item => item.identity}
          contentContainerStyle={styles.listContent}
          renderItem={({ item }) => (
            <HistoryItemRow
              item={item}
              attempts={reprintHistory.filter(attempt => attempt.identity === item.identity)}
              onOpen={() => navigation.navigate('HistoryDetail', { identity: item.identity })}
            />
          )}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Icon name="history" size={48} color={Colors.inactive} />
              <Text style={styles.emptyTitle}>No printed history</Text>
            </View>
          }
        />
      ) : (
        <FlatList
          data={csvProgressList}
          keyExtractor={item => item.driveFileId}
          contentContainerStyle={styles.listContent}
          renderItem={({ item }) => (
            <ArchiveProgressRow
              item={item}
              reconnecting={reconnecting}
              onRetry={() => retryArchive(item.driveFileId)}
              onReconnect={() => void handleReconnect(item.driveFileId)}
            />
          )}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Icon name="folder-outline" size={48} color={Colors.inactive} />
              <Text style={styles.emptyTitle}>No archive history</Text>
            </View>
          }
        />
      )}
    </SafeAreaView>
  );
}

function HistoryItemRow({ item, attempts, onOpen }: { item: QueueItem; attempts: {attemptedAt: number; success: boolean; error?: string}[]; onOpen: () => void }) {
  const reprintReceipt = useAppStore(s => s.reprintReceipt);
  const [printing, setPrinting] = React.useState(false);
  const printedAt = item.completedAt
    ? new Date(item.completedAt).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    })
    : 'Unknown';

  return (
    <View style={styles.itemCard}>
      {/* Viewing details is separate from Reprint and never prints. */}
      <Pressable
        onPress={onOpen}
        style={({ pressed }) => pressed && styles.pressed}
        accessibilityRole="button"
        accessibilityLabel={`View details for ${item.receipt.transactionType} ${item.receipt.transactionNumber}`}>
      <View style={styles.itemHeader}>
        <View style={styles.itemTitleRow}>
          <Icon name="check-circle" size={18} color={Colors.active} />
          <Text style={styles.itemTitle}>
            {item.receipt.transactionType} {item.receipt.transactionNumber}
          </Text>
        </View>
        <View style={styles.printedBadge}>
          <Text style={styles.printedBadgeText}>Printed</Text>
        </View>
      </View>
      <View style={styles.itemMeta}>
        <View style={styles.itemMetaRow}>
          <Icon name="account-outline" size={13} color={Colors.textTertiary} />
          <Text style={styles.itemMetaText}>
            {item.receipt.customer?.name || 'N/A'}
          </Text>
        </View>
        <View style={styles.itemMetaRow}>
          <Icon name="currency-usd" size={13} color={Colors.textTertiary} />
          <Text style={styles.itemMetaText}>
            {item.receipt.financials?.total ?? '—'}
          </Text>
        </View>
      </View>
      <Text style={styles.itemDate}>
        {item.receipt.date || printedAt}
      </Text>
      {attempts.length > 0 && (
        <Text style={styles.itemDate}>
          Reprints: {attempts.length} · Latest {attempts[attempts.length - 1].success ? 'succeeded' : 'failed'} ({new Date(attempts[attempts.length - 1].attemptedAt).toLocaleString()})
        </Text>
      )}
      <View style={styles.viewDetailsRow}>
        <Text style={styles.viewDetailsText}>View details</Text>
        <Icon name="chevron-right" size={16} color={Colors.primaryLight} />
      </View>
      </Pressable>
      <Pressable
        style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed, printing && { opacity: 0.6 }]}
        disabled={printing}
        accessibilityRole="button"
        accessibilityLabel={`Reprint ${item.receipt.transactionType} ${item.receipt.transactionNumber}`}
        onPress={() => Alert.alert(
          'Reprint receipt?',
          `${item.receipt.transactionType} ${item.receipt.transactionNumber}${item.receipt.customer?.name ? ` for ${item.receipt.customer.name}` : ''}`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Reprint', onPress: async () => {
              setPrinting(true);
              try {
                const result = await reprintReceipt(item.identity);
                Alert.alert(result.success ? 'Reprint sent' : 'Reprint failed', result.success ? 'The saved receipt was sent to the selected printer.' : (result.error || 'The printer could not print this receipt.'));
              } finally {
                setPrinting(false);
              }
            } },
          ],
        )}>
        {printing ? <ActivityIndicator size="small" color={Colors.primary} /> : <Icon name="printer" size={16} color={Colors.primary} />}
        <Text style={[styles.retryBtnText, { color: Colors.primary }]}>{printing ? 'Reprinting…' : 'Reprint'}</Text>
      </Pressable>
    </View>
  );
}

function ArchiveProgressRow({ item, reconnecting, onRetry, onReconnect }: {
  item: CsvProgress;
  reconnecting: boolean;
  onRetry: () => void;
  onReconnect: () => void;
}) {
  const isFailed = item.archiveStatus === 'FAILED';
  const isPending = item.archiveStatus === 'PENDING' || item.archiveStatus === 'ARCHIVING';
  const statusLabel = isFailed ? 'Archive failed' : isPending
    ? (item.printedCount >= item.expectedCount ? 'Printed — Archive Pending' : 'Waiting to print')
    : 'Archived';

  return (
    <View style={[styles.itemCard, isFailed && styles.itemCardFailed]}>
      <View style={styles.itemHeader}>
        <View style={styles.itemTitleRow}>
          <Icon
            name={isFailed ? 'alert-circle' : isPending ? 'clock-outline' : 'check-circle'}
            size={18}
            color={isFailed ? Colors.error : isPending ? Colors.textSecondary : Colors.active}
          />
          <Text style={styles.itemTitle} numberOfLines={1}>
            CSV File
          </Text>
        </View>
        <Text style={[styles.itemStatus, isFailed && styles.itemStatusFailed, !isFailed && !isPending && styles.itemStatusSuccess]}>
          {statusLabel}
        </Text>
      </View>
      <Text style={styles.itemDetails}>
        Printed: {item.printedCount} of {item.expectedCount} transactions
      </Text>

      {isFailed && item.archiveError && (
        <Text style={styles.itemError}>{item.archiveError}</Text>
      )}

      {archiveNeedsReconnect(item) && (
        <Pressable
          style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed]}
          onPress={onReconnect}
          disabled={reconnecting}
          accessibilityLabel="Reconnect Google Drive">
          <Icon name="google-drive" size={16} color={Colors.error} />
          <Text style={styles.retryBtnText}>{reconnecting ? 'Reconnecting…' : 'Reconnect Google Drive'}</Text>
        </Pressable>
      )}

      {isFailed && (
        <Pressable
          style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed]}
          onPress={onRetry}>
          <Icon name="refresh" size={16} color={Colors.error} />
          <Text style={styles.retryBtnText}>Retry Archive</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.background },
  headerArea: {
    padding: Spacing.base,
    backgroundColor: Colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    ...Shadow.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tabRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    padding: 2,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  tabBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.sm - 2,
  },
  tabBtnActive: {
    backgroundColor: Colors.primary,
  },
  tabText: {
    ...Typography.captionMedium,
    color: Colors.textSecondary,
  },
  tabTextActive: {
    color: '#fff',
    fontWeight: '600',
  },
  clearBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    padding: Spacing.sm,
    borderRadius: BorderRadius.sm,
    borderWidth: 1,
    borderColor: Colors.errorDim,
    backgroundColor: `${Colors.error}11`,
  },
  clearBtnText: {
    ...Typography.captionMedium,
    color: Colors.error,
  },
  listContent: {
    padding: Spacing.base,
    gap: Spacing.sm,
    paddingBottom: Spacing.xxl,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: Spacing.xxl,
    gap: Spacing.sm,
  },
  emptyTitle: {
    ...Typography.bodyMedium,
    color: Colors.textSecondary,
    fontWeight: '600',
  },
  itemCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.md,
    ...Shadow.sm,
  },
  itemCardFailed: {
    borderColor: `${Colors.error}55`,
    backgroundColor: Colors.errorDim,
  },
  itemHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.xs,
  },
  itemTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    flex: 1,
  },
  itemTitle: {
    ...Typography.bodyMedium,
    color: Colors.textPrimary,
    fontWeight: '600',
    flexShrink: 1,
  },
  itemStatus: {
    ...Typography.captionMedium,
    color: Colors.textSecondary,
  },
  itemStatusFailed: {
    color: Colors.error,
  },
  itemStatusSuccess: {
    color: Colors.active,
  },
  itemDetails: {
    ...Typography.caption,
    color: Colors.textSecondary,
    marginBottom: Spacing.xs,
  },
  itemError: {
    ...Typography.caption,
    color: Colors.error,
    marginTop: Spacing.xs,
    marginBottom: Spacing.sm,
  },
  itemDate: {
    ...Typography.caption,
    color: Colors.textTertiary,
    fontSize: 10,
    marginTop: Spacing.xs,
  },
  viewDetailsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xxs,
    marginTop: Spacing.xs,
  },
  viewDetailsText: {
    ...Typography.captionMedium,
    color: Colors.primaryLight,
  },
  printedBadge: {
    backgroundColor: `${Colors.active}18`,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: `${Colors.active}40`,
  },
  printedBadgeText: {
    ...Typography.label,
    color: Colors.active,
    fontWeight: '700',
  },
  itemMeta: {
    gap: 4,
    marginBottom: Spacing.xs,
  },
  itemMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  itemMetaText: {
    ...Typography.caption,
    color: Colors.textSecondary,
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
    backgroundColor: Colors.background,
    borderWidth: 1,
    borderColor: `${Colors.error}55`,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.sm,
    marginTop: Spacing.xs,
  },
  retryBtnText: {
    ...Typography.captionMedium,
    color: Colors.error,
  },
  pressed: {
    opacity: 0.75,
  },
});
