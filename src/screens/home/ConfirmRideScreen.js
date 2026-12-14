import React, { useRef, useCallback, useState, useEffect, useMemo } from 'react';
import {
  View, Text, StyleSheet, Pressable, ActivityIndicator, Alert,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import ProfessionalRideMap from '../../components/map/ProfessionalRideMap';
import UberPickupMarker from '../../components/map/UberPickupMarker';
import UberDestinationMarker from '../../components/map/UberDestinationMarker';
import ProfessionalRoutePolyline from '../../components/map/ProfessionalRoutePolyline';
import AppButton from '../../components/common/AppButton';
import LocationPinButton from '../../components/ui/LocationPinButton';
import { X, MapPin, Clock, Flag, ArrowLeft, Banknote, Wallet } from 'lucide-react-native';
import { colors } from '../../constants/colors';
import { fontSize, fontWeight } from '../../constants/typography';
import { shadow, borderRadius } from '../../constants/layout';
import useLocationStore from '../../store/locationStore';
import useRideStore from '../../store/rideStore';
import useAuthStore from '../../store/authStore';
import useRoute from '../../hooks/useRoute';
import { haversineDistance, estimateDuration } from '../../utils/distanceUtils';
import { createTrip, getActiveTrip, getWalletBalance } from '../../services/tripService';
import { connectSocket, joinRiderRoom } from '../../services/socketService';
import { getFareEstimateForCategory } from '../../utils/fareEstimates';
import { parseTripPollResponse } from '../../utils/tripLifecycle';
import { initSslPinning } from '../../security/sslPinning';

const ADDIS_ABABA_COORDS = { latitude: 9.0192, longitude: 38.7525 };
const formatDistance = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveVehicleCategoryRequestValue(category) {
  return (
    category?.slug ||
    category?.vehicle_category ||
    category?.name ||
    ''
  );
}

/**
 * Maps any vehicle category display name → valid backend enum value.
 * Backend only accepts: economy | comfort | business
 */
// Removed legacy CATEGORY_ENUM_MAP as we now use dynamic names from the database

export default function ConfirmRideScreen({ navigation, route }) {
  const isRetry = route?.params?.retry === true;
  const insets = useSafeAreaInsets();
  const mapRef = useRef(null);
  const [loading, setLoading] = useState(false);
  // Measured, not guessed — footerCard's minHeight can grow with content, so
  // a flat edgePadding number drifts out of sync and hides the pickup/
  // destination pins behind it on devices it wasn't eyeballed against.
  const [footerHeight, setFooterHeight] = useState(0);

  // Every rider picks Cash or Wallet themselves — no more guessing "diaspora"
  // from signup method (Google/Apple sign-up does NOT reliably mean diaspora;
  // a local rider can sign up that way too, and was getting wrongly forced
  // into wallet-only with no way to pay cash standing right there with money
  // in hand). walletInfo is fetched once on mount purely to have the real
  // balance ready for the insufficient-balance check if Wallet is picked —
  // null while loading, so Confirm stays disabled rather than letting them
  // pick Wallet against a balance we haven't actually fetched yet.
  const [walletInfo, setWalletInfo] = useState(null);
  const [paymentMethod, setPaymentMethod] = useState(null);

  const { userCoords, pickup, destination } = useLocationStore();
  const { categories, selectedCategoryId, setTripData, setTripStatus, fareEstimates, routeInfo, hydrateActiveTrip } = useRideStore();
  const { token, user } = useAuthStore();

  const displayCoords = userCoords ?? ADDIS_ABABA_COORDS;
  const selectedCategory = categories.find((c) => c.id === selectedCategoryId) || null;
  const requestedVehicleCategory = useMemo(
    () => resolveVehicleCategoryRequestValue(selectedCategory),
    [selectedCategory]
  );

  const distKm = routeInfo?.distance_km
    || (userCoords && destination
      ? haversineDistance(userCoords.latitude, userCoords.longitude, destination.lat, destination.lng)
      : 0);
  const durMin = routeInfo?.duration_min || estimateDuration(distKm);

  // Price must come from the backend/Admin-defined fare estimate.
  const serverEstimate = getFareEstimateForCategory(fareEstimates, selectedCategory);

  const fare = serverEstimate?.fare != null ? parseFloat(serverEstimate.fare) : null;

  const isLiveFare = fare != null;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await getWalletBalance(token);
        const data = res?.data ?? res;
        if (cancelled) return;
        setWalletInfo({ balance: parseFloat(data?.balance ?? 0) });
      } catch (_) {
        // Non-fatal — if they pick Wallet anyway with an unknown (0)
        // balance, the insufficient-balance check below still catches it
        // before a trip is created; it just can't happen to under-count a
        // real balance since 0 can only ever fail that check, never pass it.
        if (!cancelled) setWalletInfo({ balance: 0 });
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  // Re-fetch on focus (not just mount) — this screen stays mounted
  // underneath WalletTopUp in the stack, so returning from a top-up needs a
  // fresh balance, not the stale pre-deposit one that was here on first load.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      (async () => {
        try {
          const res = await getWalletBalance(token);
          const data = res?.data ?? res;
          if (!cancelled) setWalletInfo({ balance: parseFloat(data?.balance ?? 0) });
        } catch (_) {
          /* keep whatever balance is already shown */
        }
      })();
      return () => { cancelled = true; };
    }, [token])
  );

  const { coordinates: routeCoords } = useRoute(
    userCoords,
    destination ? { latitude: destination.lat, longitude: destination.lng } : null
  );

  const arrivalTime = useMemo(() => {
    if (!durMin || durMin <= 0) return null;
    const eta = new Date(Date.now() + durMin * 60 * 1000);
    return eta.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }, [durMin]);

  const handleRecenter = useCallback(() => {
    if (mapRef.current && userCoords && destination) {
      // 260 is a safe fallback for the sliver of time before the footer's
      // first onLayout fires; footerHeight (once measured) is exact.
      const bottomClearance = (footerHeight || 260) + 24;
      mapRef.current.fitToCoordinates(
        [
          { latitude: userCoords.latitude, longitude: userCoords.longitude },
          { latitude: destination.lat, longitude: destination.lng },
        ],
        {
          edgePadding: { top: 60, right: 30, bottom: bottomClearance, left: 30 },
          animated: true,
        }
      );
    }
  }, [userCoords, destination, footerHeight]);

  // Auto-focus on the route once coordinates are available
  useEffect(() => {
    if (userCoords && destination) {
      const timer = setTimeout(handleRecenter, 500);
      return () => clearTimeout(timer);
    }
  }, [userCoords?.latitude, destination?.lat, handleRecenter]);

  const handleConfirm = async () => {
    if (loading) return;
    if (!destination || !selectedCategory || !requestedVehicleCategory) return;
    // Every rider must actively pick Cash or Wallet — no silent default.
    // Cash needs nothing further; Wallet additionally needs the balance
    // fetch to have resolved so the check below has a real number to use.
    if (!paymentMethod || (paymentMethod === 'wallet' && !walletInfo)) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    // This is a friendlier early warning before committing to the search
    // screen — the backend re-fetches the real balance and enforces this
    // same check again authoritatively, so a stale/cached number here can
    // only produce an unnecessary alert, never a wrongly-approved trip.
    if (paymentMethod === 'wallet' && fare != null) {
      const balance = walletInfo.balance;
      if (balance < fare) {
        Alert.alert(
          'Insufficient Wallet Balance',
          `Your wallet balance (ETB ${balance.toFixed(2)}) is less than the estimated fare (ETB ${Math.round(fare)}). Please top up before booking.`,
          [{ text: 'OK' }],
        );
        return;
      }
    }

    setLoading(true);

    try {
      await initSslPinning();
    } catch (error) {
      setLoading(false);
      Alert.alert('Unable to request trip', error?.message || 'Secure connection unavailable. Please retry.');
      return;
    }

    // ⚡ 1. Set OPTIMISTIC state immediately (no wait)
    const optimisticTripData = {
      id: `pending-${Date.now()}`,  // Temporary ID until backend responds
      status: 'searching',
      pickup_address: pickup?.name || pickup?.address || 'Current Location',
      dropoff_address: destination.name || destination.address || 'Destination',
      pickup_lat: displayCoords.latitude,
      pickup_lng: displayCoords.longitude,
      dropoff_lat: destination.lat,
      dropoff_lng: destination.lng,
      vehicle_category: requestedVehicleCategory,
      payment_method: paymentMethod,
      estimated_fare_etb: Number(fare) || 0,
      distance_km: distKm,
      duration_min: durMin,
    };

    // ⚡ 2. Update state and navigate INSTANTLY
    setTripData(optimisticTripData);
    setTripStatus('searching');
    navigation.replace('Searching');
    setLoading(false);

    // ⚡ 3. Create trip in BACKGROUND (user already on SearchingScreen)
    try {
      // Connect socket in parallel with trip creation
      try {
        connectSocket(token);
        joinRiderRoom(user?.id);
      } catch (_) {
        // HTTP booking and polling remain usable if socket setup fails.
      }

      // POST /trips request (now in background)
      const res = await createTrip(
        {
          pickup_lat: displayCoords.latitude,
          pickup_lng: displayCoords.longitude,
          pickup_address: pickup?.name || pickup?.address || 'Current Location',
          dropoff_lat: destination.lat,
          dropoff_lng: destination.lng,
          dropoff_address: destination.name || destination.address || 'Destination',
          vehicle_category: requestedVehicleCategory,
          payment_method: paymentMethod,
          distance_km: distKm,
          duration_min: durMin,
          estimated_fare_etb: Math.round(Number(fare) || 0),
        },
        token
      );

      // ⚡ 4. Update UI with REAL response from backend
      const trip = res?.data ?? res;
      const tripFare = parseFloat(trip?.total_fare_etb ?? trip?.estimated_fare_etb) || fare;

      setTripData({
        ...trip,
        estimated_fare_etb: tripFare,
        distance_km: trip?.estimated_distance_km ?? trip?.distance_km ?? distKm,
        duration_min: trip?.estimated_duration_min ?? trip?.duration_min ?? durMin,
      });
    } catch (err) {
      // ⚠️ Error occurred in background — show alert but don't navigate away
      const code = err.code || '';
      const status = err.status;

      // apiClient's global 401 handler already showed the session-expired
      // banner and is logging the rider out — a second local alert here
      // (asking them to tap "Go Back" while the app is already navigating
      // them to the login screen out from under this one) is redundant and
      // conflicting, not helpful. Nothing further to show.
      if (status === 401) return;

      let title = 'Error Confirming Trip';
      let msg = err.message || 'Could not confirm trip. Please try again.';

      if (status === 402 || code === 'INSUFFICIENT_BALANCE' || code === 'LOW_BALANCE') {
        title = 'Insufficient Balance';
        msg = 'Your wallet balance is too low for this trip. Please top up and try again.';
      } else if (status === 403) {
        title = 'Access Denied';
      } else if (status === 409 || code === 'ACTIVE_TRIP_EXISTS') {
        title = 'Active Trip';
        msg = 'You already have an active trip. Please complete or cancel it first.';
      } else if (status === 422 && code === 'OUTSIDE_SERVICE_AREA') {
        title = 'Service Unavailable';
        msg = 'Service not available in your area yet.';
      } else if (status === 422 && code === 'DROPOFF_OUTSIDE_SERVICE_AREA') {
        title = 'Destination Outside City';
        msg = err.message || 'Pick a destination inside the city.';
      }

      if (status === 409 || code === 'ACTIVE_TRIP_EXISTS') {
        try {
          const activeRes = await getActiveTrip(token);
          const root = activeRes?.data ?? activeRes;
          const { status: activeStatus, trip: activeTrip, driver: activeDriver } = parseTripPollResponse(root);
          if (activeTrip && activeStatus) {
            hydrateActiveTrip({ trip: activeTrip, status: activeStatus, driver: activeDriver });
            navigation.replace('ActiveTripResume');
            return;
          }
        } catch (_) {}
      }

      if (status === 408 || status >= 500 || code === 'TIMEOUT') {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            await sleep(1500);
            const activeRes = await getActiveTrip(token);
            const root = activeRes?.data ?? activeRes;
            const { status: activeStatus, trip: activeTrip, driver: activeDriver } = parseTripPollResponse(root);
            if (activeTrip && activeStatus) {
              hydrateActiveTrip({ trip: activeTrip, status: activeStatus, driver: activeDriver });
              navigation.replace('ActiveTripResume');
              return;
            }
          } catch (_) {}
        }
        return;
      }

      // Show error alert while still on SearchingScreen
      Alert.alert(title, msg, [
        {
          text: 'Go Back',
          onPress: () => {
            useRideStore.setState({ tripId: null, tripData: null, tripStatus: 'idle', driver: null });
            navigation.replace('ConfirmRide', { retry: true });
          },
        },
      ]);
    }
  };

  return (
    <View style={styles.container}>

      {/* Map — fills most of screen */}
      <View style={styles.mapContainer}>
        <ProfessionalRideMap
          mapRef={mapRef}
          style={StyleSheet.absoluteFillObject}
          showStreetNames={true}
          showRoadLines={true}
          initialRegion={{
            latitude: displayCoords.latitude,
            longitude: displayCoords.longitude,
            latitudeDelta: 0.005,
            longitudeDelta: 0.005,
          }}
        >
          {userCoords && (
            <UberPickupMarker
              coordinate={userCoords}
              title={pickup?.name || 'Current Location'}
              animated={true}
            />
          )}
          {destination && (
            <UberDestinationMarker
              coordinate={{ latitude: destination.lat, longitude: destination.lng }}
              title={destination?.name || 'Destination'}
            />
          )}
          <ProfessionalRoutePolyline coordinates={routeCoords} />
        </ProfessionalRideMap>

        {/* Back button */}
        <Pressable
          style={[styles.backBtn, { top: insets.top + 12 }]}
          onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); navigation.goBack(); }}
          android_ripple={{ color: 'rgba(0,0,0,0.1)', borderless: true }}
        >
          <X size={20} color={colors.textPrimary} />
        </Pressable>

        {/* Recenter */}
        <LocationPinButton style={[styles.pinBtn, { top: insets.top + 12 }]} onPress={handleRecenter} />

        {/* Route info chip at top */}
        <View style={[styles.routeInfoChip, { top: insets.top + 70 }]} pointerEvents="none">
          <MapPin size={11} color={colors.primary} />
          <Text style={styles.routeDistanceText}>{formatDistance(distKm)}</Text>
          <View style={styles.routeChipDivider} />
          <Clock size={11} color={colors.primary} />
          <Text style={styles.routeDistanceText}>{Math.round(durMin)} min</Text>
          {arrivalTime && (
            <>
              <View style={styles.routeChipDivider} />
              <Flag size={11} color={colors.primary} />
              <Text style={styles.routeDistanceText}>{arrivalTime}</Text>
            </>
          )}
        </View>
      </View>

      {/* Footer card — trip details + confirm button */}
      <View
        style={[styles.footerCard, { paddingBottom: Math.max(12, insets.bottom) + 6 }]}
        onLayout={(e) => setFooterHeight(e.nativeEvent.layout.height)}
      >
        <View style={styles.table}>
          <View style={styles.tableRow}>
            <Text style={styles.tableLabel}>Pickup</Text>
            <Text style={styles.tableValue} numberOfLines={1}>
              {pickup?.name || 'Current Location'}
            </Text>
          </View>
          <View style={styles.tableDivider} />
          <View style={styles.tableRow}>
            <Text style={styles.tableLabel}>Destination</Text>
            <Text style={styles.tableValue} numberOfLines={1}>
              {destination?.name || '—'}
            </Text>
          </View>
          <View style={styles.tableDivider} />
          <View style={styles.tableRow}>
            <Text style={styles.tableLabel}>Vehicle</Text>
            <Text style={styles.tableValue}>{selectedCategory?.name || '—'}</Text>
          </View>
          <View style={styles.tableDivider} />
          <View style={styles.tableRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={styles.tableLabel}>Estimated Fare</Text>
              {isLiveFare && (
                <View style={styles.liveTag}>
                  <Text style={styles.liveText}>LIVE</Text>
                </View>
              )}
            </View>
            <Text style={styles.priceValue}>{fare != null ? `ETB ${Math.round(fare)}` : '—'}</Text>
          </View>
        </View>

        <View style={styles.paymentRow}>
          <Pressable
            style={[styles.paymentOption, paymentMethod === 'cash' && styles.paymentOptionSelected]}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              setPaymentMethod('cash');
            }}
            android_ripple={{ color: 'rgba(0,0,0,0.06)' }}
          >
            <Banknote size={18} color={paymentMethod === 'cash' ? colors.primary : colors.textSecondary} />
            <Text style={[styles.paymentOptionText, paymentMethod === 'cash' && styles.paymentOptionTextSelected]}>
              Cash
            </Text>
          </Pressable>
          <Pressable
            style={[styles.paymentOption, paymentMethod === 'wallet' && styles.paymentOptionSelected]}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              setPaymentMethod('wallet');
              // Balance already known and it's not enough — send them straight
              // to top up instead of letting them hit the same wall at Confirm.
              // Many local riders sign up without a card, so this needs to be
              // an easy, immediate next step, not a dead-end alert.
              if (walletInfo != null && fare != null && walletInfo.balance < fare) {
                navigation.navigate('WalletTopUp');
              }
            }}
            android_ripple={{ color: 'rgba(0,0,0,0.06)' }}
          >
            <Wallet size={18} color={paymentMethod === 'wallet' ? colors.primary : colors.textSecondary} />
            <Text style={[styles.paymentOptionText, paymentMethod === 'wallet' && styles.paymentOptionTextSelected]}>
              Wallet
            </Text>
          </Pressable>
        </View>

        {paymentMethod === 'wallet' && (
          <View style={styles.walletBalanceRow}>
            {walletInfo == null ? (
              <Text style={styles.walletBalanceText}>Checking balance…</Text>
            ) : (
              <Text
                style={[
                  styles.walletBalanceText,
                  fare != null && walletInfo.balance < fare
                    ? styles.walletBalanceInsufficient
                    : styles.walletBalanceOk,
                ]}
              >
                Wallet balance: ETB {walletInfo.balance.toFixed(2)}
                {fare != null && walletInfo.balance < fare ? ' — not enough for this fare' : ''}
              </Text>
            )}
          </View>
        )}

        <View style={styles.actionRow}>
          <Pressable
            style={styles.actionBackBtn}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              navigation.goBack();
            }}
          >
            <ArrowLeft size={22} color={colors.white} />
          </Pressable>

          <View style={{ flex: 1 }}>
            <AppButton
              title={loading ? 'Confirming…' : isRetry ? 'Find Again' : `Confirm ${selectedCategory?.name || 'Ride'}`}
              onPress={handleConfirm}
              disabled={
                loading || !destination || !selectedCategory || fare == null ||
                !paymentMethod || (paymentMethod === 'wallet' && !walletInfo)
              }
              loading={loading}
              shimmer={true}
              style={styles.confirmBtn}
            />
          </View>
        </View>
      </View>

    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f5f5f5' },

  mapContainer: {
    flex: 1,
  },

  backBtn: {
    position: 'absolute', left: 16,
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: colors.white,
    justifyContent: 'center', alignItems: 'center',
    zIndex: 10, ...shadow.md,
  },
  pinBtn: { position: 'absolute', right: 16, zIndex: 10 },

  footerCard: {
    backgroundColor: colors.white,
    borderTopLeftRadius: borderRadius['2xl'],
    borderTopRightRadius: borderRadius['2xl'],
    paddingTop: 16,
    paddingHorizontal: 20,
    borderTopWidth: 1,
    borderColor: colors.border,
    minHeight: '38%',
    ...shadow.lg,
    elevation: 18,
  },
  table: {
    marginBottom: 16,
    borderRadius: borderRadius.xl,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.backgroundAlt,
    overflow: 'hidden',
    paddingHorizontal: 12,
  },
  tableRow: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center', paddingVertical: 12,
  },
  tableLabel: { fontSize: fontSize.md, color: colors.textSecondary, fontWeight: fontWeight.medium },
  tableValue: {
    fontSize: fontSize.md, color: colors.textPrimary, fontWeight: fontWeight.semibold,
    flex: 1, textAlign: 'right', marginLeft: 12,
  },
  tableDivider: { height: 1, backgroundColor: colors.border },
  priceValue: { fontSize: fontSize.xl, fontWeight: fontWeight.bold, color: colors.primary },
  paymentRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 12,
  },
  paymentOption: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 12,
    borderRadius: borderRadius.xl,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.backgroundAlt,
  },
  paymentOptionSelected: {
    borderColor: colors.primary,
    backgroundColor: 'rgba(47, 112, 199, 0.08)',
  },
  paymentOptionText: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    color: colors.textSecondary,
  },
  paymentOptionTextSelected: {
    color: colors.primary,
  },
  walletBalanceRow: {
    marginTop: -4,
    marginBottom: 10,
    paddingHorizontal: 4,
  },
  walletBalanceText: {
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
    color: colors.textSecondary,
  },
  walletBalanceOk: {
    color: colors.success,
  },
  walletBalanceInsufficient: {
    color: colors.error,
    fontWeight: fontWeight.semibold,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 6,
  },
  actionBackBtn: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  confirmBtn: {
    width: '100%',
    minHeight: 52,
    paddingVertical: 10,
    marginTop: 0,
    backgroundColor: colors.primary,
  },
  liveTag: {
    backgroundColor: '#DCFCE7',
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 2,
  },
  liveText: {
    fontSize: 9,
    fontWeight: '700',
    color: '#16A34A',
    letterSpacing: 0.5,
  },
  routeInfoChip: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.95)',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: borderRadius.pill,
    borderWidth: 1,
    borderColor: 'rgba(0,0,0,0.05)',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.1,
    shadowRadius: 10,
    elevation: 6,
    zIndex: 100,
  },
  routeDistanceText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.textPrimary,
    marginLeft: 6,
  },
  routeChipDivider: {
    width: 1,
    height: 12,
    backgroundColor: colors.border,
    marginHorizontal: 10,
  },
});
