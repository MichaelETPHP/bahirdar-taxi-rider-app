import { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  SectionList,
  Animated,
  Easing,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import {
  ArrowLeft,
  MapPin,
  Clock,
  Search,
  X,
  Navigation,
  Landmark,
  TrendingUp,
  Star,
  MapPinOff,
} from 'lucide-react-native';
import { colors } from '../../constants/colors';
import { fontSize, fontWeight, fontFamilySemiBold, fontFamilyMedium, fontFamilyRegular } from '../../constants/typography';
import { borderRadius, shadow, inputHeight } from '../../constants/layout';
import useLocationStore from '../../store/locationStore';
import {
  searchPlaces,
  searchPlacesFull,
  getPlaceDetails,
  detectCity,
  newPlacesSession,
} from '../../services/locationServiceV2';
import { saveSearchPlace, getSearchHistory, removeFromHistory, clearSearchHistory } from '../../services/searchHistoryService';
import { formatMeters } from '../../utils/distanceUtils';

const SEARCH_DEBOUNCE_MS = 250;

// City centers — used when userCoords not yet available
// Keys match the area field returned by detectCity (city.toLowerCase().replace(/\s+/g,''))
const CITY_CENTERS = {
  bahirdar:    { latitude: 11.5955, longitude: 37.3944 },
  addisababa:  { latitude: 9.0192,  longitude: 38.7469 },
};

const SOURCE_ICON = { landmark: Landmark, popular: TrendingUp };

/** Server result → list row. Landmarks / full-search results carry coordinates already. */
function toRow(p) {
  return {
    placeId: p.placeId,
    name: p.mainText,
    address: [p.category, p.secondaryText].filter(Boolean).join(' · '),
    description: p.description,
    source: p.source,
    distanceMeters: p.distanceMeters ?? null,
    rating: p.rating ?? null,
    lat: p.lat,
    lng: p.lng,
  };
}

export default function SearchScreen({ navigation }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [fullSearch, setFullSearch] = useState(false); // results came from the Search key
  const [selecting, setSelecting] = useState(false);
  const [notice, setNotice] = useState(null);          // e.g. picked place outside the city
  const [searchHistory, setSearchHistory] = useState([]);
  const [city, setCity] = useState(null);              // { key, name, available }
  const debounceRef = useRef(null);
  const searchSeqRef = useRef(0);
  const sessionRef = useRef(newPlacesSession());
  const inputRef = useRef(null);
  const resultAnim = useRef(new Animated.Value(1)).current;
  const hadResultsRef = useRef(false);

  const {
    setDestination, addToRecentDestination,
    recentDestinations, userCoords,
  } = useLocationStore();

  // Resolve which point to search around
  const getBiasCoords = useCallback(() => {
    if (userCoords?.latitude && userCoords?.longitude) {
      return { lat: userCoords.latitude, lng: userCoords.longitude };
    }
    // Bahir Dar is the default while GPS / city detection are still pending.
    const center = (city?.key && CITY_CENTERS[city.key]) ? CITY_CENTERS[city.key] : CITY_CENTERS.bahirdar;
    return { lat: center.latitude, lng: center.longitude };
  }, [userCoords, city]);

  // Detect city on mount
  useEffect(() => {
    const lat = userCoords?.latitude;
    const lng = userCoords?.longitude;
    if (!lat || !lng) return;
    detectCity(lat, lng).then((result) => {
      if (!result) return;
      setCity({ key: result.area, name: result.isActive ? result.city : null, available: !!result.isActive });
    });
  }, []);

  // Load search history
  useEffect(() => {
    getSearchHistory().then(setSearchHistory).catch(() => {});
  }, []);

  const handleDeleteHistoryItem = useCallback(async (placeId) => {
    await removeFromHistory(placeId).catch(() => {});
    setSearchHistory((prev) => prev.filter((p) => p.placeId !== placeId));
  }, []);

  const handleClearHistory = useCallback(async () => {
    await clearSearchHistory().catch(() => {});
    setSearchHistory([]);
  }, []);

  // Fade the list in only when it first appears — not on every keystroke,
  // which riders do dozens of times per search.
  useEffect(() => {
    const has = results.length > 0;
    if (has && !hadResultsRef.current) {
      resultAnim.setValue(0);
      Animated.timing(resultAnim, {
        toValue: 1, duration: 180, useNativeDriver: true, easing: Easing.bezier(0.23, 1, 0.32, 1),
      }).start();
    }
    hadResultsRef.current = has;
  }, [results]);

  // Debounced as-you-type search
  useEffect(() => {
    setNotice(null);
    setFullSearch(false);
    if (!query.trim()) {
      setResults([]);
      setLoading(false);
      return;
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // Responses can arrive out of order; only the latest request may write.
    const seq = ++searchSeqRef.current;
    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const { lat, lng } = getBiasCoords();
        const apiResults = await searchPlaces(query.trim(), lat, lng, { session: sessionRef.current });
        if (seq !== searchSeqRef.current) return;
        setResults(apiResults.map(toRow));
      } catch {
        if (seq === searchSeqRef.current) setResults([]);
      } finally {
        if (seq === searchSeqRef.current) setLoading(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [query, getBiasCoords]);

  // Search key → full results (up to 20, with coordinates and ratings)
  const runFullSearch = useCallback(async () => {
    const q = query.trim();
    if (q.length < 2) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const seq = ++searchSeqRef.current;
    setLoading(true);
    try {
      const { lat, lng } = getBiasCoords();
      const list = await searchPlacesFull(q, lat, lng);
      if (seq !== searchSeqRef.current) return;
      setResults(list.map(toRow));
      setFullSearch(true);
    } finally {
      if (seq === searchSeqRef.current) setLoading(false);
    }
  }, [query, getBiasCoords]);

  const resolveCoords = useCallback(async (item) => {
    if (item.lat != null && item.lng != null) {
      return { placeId: item.placeId, name: item.name, address: item.description || item.address, lat: item.lat, lng: item.lng };
    }
    if (!item.placeId) return null;
    const { lat, lng } = getBiasCoords();
    const details = await getPlaceDetails(item.placeId, { lat, lng, session: sessionRef.current });
    if (details?.outside) {
      setNotice(details.message || 'That place is outside the service area.');
      return null;
    }
    return details || null;
  }, [getBiasCoords]);

  const handleSelect = useCallback(
    async (item) => {
      setSelecting(true);
      setNotice(null);

      const finalItem = await resolveCoords(item);
      // A pick ends the Google billing session; the next search starts a new one.
      sessionRef.current = newPlacesSession();
      if (!finalItem) { setSelecting(false); return; }

      try {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await saveSearchPlace({
          placeId: finalItem.placeId,
          name: finalItem.name,
          address: finalItem.address,
          lat: finalItem.lat,
          lng: finalItem.lng,
        });
        addToRecentDestination(finalItem);

        setDestination(finalItem);

        navigation.goBack();
      } catch {
        navigation.goBack();
      } finally {
        setSelecting(false);
      }
    },
    [resolveCoords, addToRecentDestination, setDestination, navigation],
  );

  // Splits `text` around every case-insensitive occurrence of `query` and
  // renders matching segments in emerald so the user can see exactly what matched.
  const HighlightText = useCallback(({ text = '', query: q = '', style }) => {
    if (!q) return <Text style={style} numberOfLines={1}>{text}</Text>;
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
    const lower = q.toLowerCase();
    return (
      <Text style={style} numberOfLines={1}>
        {parts.map((part, i) =>
          part.toLowerCase() === lower
            ? <Text key={i} style={styles.highlight}>{part}</Text>
            : part
        )}
      </Text>
    );
  }, []);

  const renderResult = useCallback(
    ({ item, section }) => {
      const isRecent = section?.key === 'recent' || section?.key === 'history';
      const IconComp = isRecent ? Clock : (SOURCE_ICON[item.source] ?? MapPin);
      const isLandmark = !isRecent && item.source === 'landmark';
      const needle   = isRecent ? '' : query.trim();
      const distance = isRecent ? '' : formatMeters(item.distanceMeters);

      return (
        <TouchableOpacity
          style={styles.item}
          onPress={() => handleSelect(item)}
          activeOpacity={0.7}
          disabled={selecting}
          accessibilityRole="button"
          accessibilityLabel={[item.name, item.address, distance].filter(Boolean).join(', ')}
        >
          <View style={[styles.itemIcon, isRecent && styles.itemIconRecent, isLandmark && styles.itemIconLandmark]}>
            <IconComp size={15} color={isRecent ? colors.textSecondary : isLandmark ? '#7C3AED' : colors.primary} />
          </View>
          <View style={styles.itemText}>
            <HighlightText text={item.name} query={needle} style={styles.itemName} />
            {!!item.address && (
              <HighlightText text={item.address} query={needle} style={styles.itemAddress} />
            )}
          </View>
          {isRecent ? (
            <TouchableOpacity
              onPress={() => handleDeleteHistoryItem(item.placeId)}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={styles.deleteBtn}
              accessibilityLabel={`Remove ${item.name}`}
            >
              <X size={14} color={colors.textSecondary} />
            </TouchableOpacity>
          ) : (
            <View style={styles.itemMeta}>
              {!!distance && <Text style={styles.itemDistance}>{distance}</Text>}
              {item.rating != null && (
                <View style={styles.ratingRow}>
                  <Star size={10} color={colors.warning} fill={colors.warning} />
                  <Text style={styles.ratingText}>{Number(item.rating).toFixed(1)}</Text>
                </View>
              )}
            </View>
          )}
        </TouchableOpacity>
      );
    },
    [handleSelect, selecting, query, handleDeleteHistoryItem],
  );

  const renderSectionHeader = useCallback(({ section }) => (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionLabel}>{section.title}</Text>
      {section.key === 'history' && (
        <TouchableOpacity onPress={handleClearHistory} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <Text style={styles.clearAllText}>Clear all</Text>
        </TouchableOpacity>
      )}
    </View>
  ), [handleClearHistory]);

  // Build sections for empty-query view
  const sections = [];
  if (searchHistory.length > 0) {
    sections.push({ key: 'history', title: 'Recent Searches', data: searchHistory });
  }
  if (recentDestinations.length > 0) {
    sections.push({ key: 'recent', title: 'Recent Destinations', data: recentDestinations });
  }

  const isSearching = query.trim().length > 0;
  const outsideArea = city?.available === false;
  const cityLabel   = city?.name || 'your city';

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            navigation.goBack();
          }}
          style={styles.backBtn}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          accessibilityLabel="Back"
        >
          <ArrowLeft size={20} color={colors.textPrimary} />
        </TouchableOpacity>

        <View style={styles.searchBox}>
          <View style={styles.destDot} />
          <TextInput
            ref={inputRef}
            style={styles.searchInput}
            placeholder="Where to?"
            placeholderTextColor={colors.textSecondary}
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={runFullSearch}
            autoFocus
            autoCorrect={false}
            returnKeyType="search"
            selectionColor={colors.primary}
          />
          {loading ? (
            <ActivityIndicator size="small" color={colors.primary} style={styles.inputRight} />
          ) : query.length > 0 ? (
            <TouchableOpacity onPress={() => setQuery('')} style={styles.inputRight} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Clear search">
              <X size={16} color={colors.textSecondary} />
            </TouchableOpacity>
          ) : null}
        </View>
      </View>


      {/* Selecting overlay */}
      {selecting && (
        <View style={styles.selectingRow}>
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={styles.selectingText}>Getting location…</Text>
        </View>
      )}

      {/* Picked place was outside the city */}
      {!!notice && (
        <View style={styles.noticeRow} accessibilityLiveRegion="polite">
          <MapPinOff size={14} color={colors.mapDestination} />
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      )}

      {/* City tag */}
      {!isSearching && city?.name && (
        <View style={styles.cityTag}>
          <Navigation size={11} color={colors.primary} />
          <Text style={styles.cityTagText}>Showing places in {cityLabel}</Text>
        </View>
      )}

      {/* Results */}
      {isSearching ? (
        <Animated.View style={{ flex: 1, opacity: resultAnim }}>
          <FlatList
            data={results}
            keyExtractor={(item) => item.id || item.placeId || item.name}
            renderItem={({ item }) => renderResult({ item, section: {} })}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            initialNumToRender={12}
            maxToRenderPerBatch={12}
            windowSize={10}
            removeClippedSubviews
            contentContainerStyle={styles.list}
            ListHeaderComponent={
              results.length > 0 ? (
                <View style={styles.searchResultsHeader}>
                  <Text style={styles.sectionLabel}>{fullSearch ? `All results in ${cityLabel}` : 'Search Results'}</Text>
                </View>
              ) : null
            }
            ListFooterComponent={
              !fullSearch && !loading && query.trim().length >= 2 && !outsideArea ? (
                <TouchableOpacity style={styles.moreRow} onPress={runFullSearch} activeOpacity={0.7} accessibilityRole="button">
                  <View style={styles.moreIcon}>
                    <Search size={14} color={colors.primary} />
                  </View>
                  <Text style={styles.moreText} numberOfLines={1}>
                    See all results for “{query.trim()}”
                  </Text>
                </TouchableOpacity>
              ) : null
            }
            ListEmptyComponent={
              !loading ? (
                <View style={styles.noResults}>
                  <View style={styles.noResultsIcon}>
                    {outsideArea ? <MapPinOff size={26} color={colors.border} /> : <Search size={26} color={colors.border} />}
                  </View>
                  <Text style={styles.noResultsTitle}>
                    {outsideArea ? "We're not in your area yet" : `No places found in ${cityLabel}`}
                  </Text>
                  <Text style={styles.noResultsSub}>
                    {outsideArea
                      ? 'Bahiran rides are only available inside our service cities.'
                      : 'Try a landmark, neighbourhood or street name'}
                  </Text>
                </View>
              ) : (
                <View style={styles.loadingRow}>
                  <ActivityIndicator color={colors.primary} />
                  <Text style={styles.loadingText}>Searching {cityLabel}…</Text>
                </View>
              )
            }
          />
        </Animated.View>
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(item) => item.id || item.placeId || item.name}
          renderItem={renderResult}
          renderSectionHeader={renderSectionHeader}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          initialNumToRender={20}
          maxToRenderPerBatch={14}
          windowSize={10}
          removeClippedSubviews
          contentContainerStyle={styles.list}
          stickySectionHeadersEnabled={false}
          ListEmptyComponent={
            <View style={styles.emptyHint}>
              <Text style={styles.emptyHintText}>Start typing a destination above</Text>
            </View>
          }
        />
      )}

    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: colors.background,
    // Rounded top corners so the modal reads as a sheet sliding up over
    // Home, not a flat full-screen swap.
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
  },

  // ── Header ─────────────────────────────────────────────────────────────
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.background,
    ...Platform.select({
      ios: { shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.06, shadowRadius: 4 },
      android: { elevation: 2 },
    }),
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
  },

  // ── Search box ──────────────────────────────────────────────────────────
  // One sharp, clean pill: destination dot + input only. Pickup used to
  // show above this as a second read-only row — removed per request, since
  // the app already knows the pickup point (GPS/Home) and never needed it
  // repeated here; this screen's only job is picking a destination.
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    height: inputHeight,
    backgroundColor: colors.backgroundAlt,
    borderRadius: borderRadius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 16,
    gap: 10,
    ...shadow.sm,
  },
  destDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.mapDestination,
    flexShrink: 0,
  },
  searchInput: {
    flex: 1,
    height: '100%',
    fontSize: fontSize.sm,
    fontFamily: fontFamilyMedium,
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  inputRight: {
    padding: 4,
  },

  // ── Selecting overlay ───────────────────────────────────────────────────
  selectingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    gap: 8,
    backgroundColor: `${colors.primary}0D`,
    borderBottomWidth: 1,
    borderBottomColor: `${colors.primary}20`,
  },
  selectingText: {
    fontSize: fontSize.sm,
    color: colors.primary,
    fontWeight: fontWeight.medium,
  },

  // ── City tag ────────────────────────────────────────────────────────────
  cityTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  cityTagText: {
    fontSize: fontSize.xs,
    fontFamily: fontFamilySemiBold,
    color: colors.primary,
    fontWeight: fontWeight.semibold,
  },

  // ── Lists ───────────────────────────────────────────────────────────────
  list: { paddingBottom: 48 },
  searchResultsHeader: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
  },
  sectionHeader: {
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 6,
    backgroundColor: colors.background,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionLabel: {
    fontSize: fontSize.xs,
    fontFamily: fontFamilySemiBold,
    fontWeight: fontWeight.bold,
    color: colors.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },

  // ── Result item ─────────────────────────────────────────────────────────
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: 14,
    backgroundColor: colors.background,
  },
  itemIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: `${colors.primary}15`,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  itemIconRecent: {
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
  },
  itemIconLandmark: {
    backgroundColor: '#7C3AED14',
  },
  itemText: { flex: 1, minWidth: 0 },
  itemMeta: {
    alignItems: 'flex-end',
    gap: 3,
    minWidth: 44,
  },
  itemDistance: {
    fontSize: fontSize.xs,
    fontFamily: fontFamilyMedium,
    fontWeight: fontWeight.medium,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  ratingText: {
    fontSize: fontSize.xs,
    fontFamily: fontFamilyMedium,
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  moreRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  moreIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    justifyContent: 'center',
    alignItems: 'center',
  },
  moreText: {
    flex: 1,
    fontSize: fontSize.base,
    fontFamily: fontFamilySemiBold,
    fontWeight: fontWeight.semibold,
    color: colors.primary,
  },
  noticeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: `${colors.mapDestination}0F`,
    borderBottomWidth: 1,
    borderBottomColor: `${colors.mapDestination}26`,
  },
  noticeText: {
    flex: 1,
    fontSize: fontSize.sm,
    fontFamily: fontFamilyMedium,
    color: colors.textPrimary,
  },
  itemName: {
    fontSize: fontSize.lg,
    fontFamily: fontFamilySemiBold,
    fontWeight: fontWeight.semibold,
    color: colors.textPrimary,
    letterSpacing: -0.2,
  },
  highlight: {
    color: '#10b981',
    fontFamily: fontFamilySemiBold,
    fontWeight: fontWeight.bold,
  },
  deleteBtn: {
    padding: 4,
    marginLeft: 4,
  },
  clearAllText: {
    fontSize: fontSize.sm,
    fontFamily: fontFamilyMedium,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  itemAddress: {
    fontSize: fontSize.base,
    fontFamily: fontFamilyRegular,
    color: colors.textSecondary,
    marginTop: 3,
    lineHeight: 18,
  },

  // ── Empty / loading states ──────────────────────────────────────────────
  noResults: {
    alignItems: 'center',
    paddingTop: 64,
    paddingHorizontal: 40,
    gap: 12,
  },
  noResultsIcon: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 4,
  },
  noResultsTitle: {
    fontSize: fontSize.md,
    fontFamily: fontFamilySemiBold,
    fontWeight: fontWeight.bold,
    color: colors.textPrimary,
    textAlign: 'center',
  },
  noResultsSub: {
    fontSize: fontSize.base,
    fontFamily: fontFamilyRegular,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 20,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 48,
    gap: 10,
  },
  loadingText: {
    fontSize: fontSize.base,
    fontFamily: fontFamilyRegular,
    color: colors.textSecondary,
  },
  emptyHint: {
    alignItems: 'center',
    paddingTop: 32,
  },
  emptyHintText: {
    fontSize: fontSize.base,
    fontFamily: fontFamilyRegular,
    color: colors.textSecondary,
  },
});
