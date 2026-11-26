// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// TEST ONLY. A minimal keeper-push RateOracle implementing the policy the
/// vectors assume, so the replay template can be exercised end to end. It is
/// not the Inference Finance RateOracle, is unaudited, and must not be
/// deployed with value.
contract MockRateOracle {
    error NotKeeper();
    error BadLength();
    error TooSoon();
    error ZeroRate(uint256 coin);
    error OutOfBounds(uint256 coin);
    error StepTooLarge(uint256 coin);
    error NoRate();
    error Stale();

    uint256 internal constant BPS = 10_000;

    address public immutable keeper;
    uint256 public immutable coins;
    uint256 public immutable maxStepBps;
    uint256 public immutable minGap;
    uint256 public immutable maxAge;
    uint256[] internal floor_;
    uint256[] internal ceiling_;

    uint256[] internal rates_;
    uint256 public lastUpdate;
    bool public hasRate;

    constructor(
        address keeper_,
        uint256[] memory floor,
        uint256[] memory ceiling,
        uint256 maxStepBps_,
        uint256 minGap_,
        uint256 maxAge_
    ) {
        require(floor.length == ceiling.length && floor.length >= 2 && floor.length <= 4, "coins");
        for (uint256 k = 0; k < floor.length; k++) {
            require(floor[k] > 0 && floor[k] <= ceiling[k], "bounds");
        }
        keeper = keeper_;
        coins = floor.length;
        floor_ = floor;
        ceiling_ = ceiling;
        maxStepBps = maxStepBps_;
        minGap = minGap_;
        maxAge = maxAge_;
    }

    /// Sets every coin's OMER rate (1e18 precision) atomically.
    function pushRates(uint256[] calldata next) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (next.length != coins) revert BadLength();
        if (hasRate && block.timestamp < lastUpdate + minGap) revert TooSoon();
        for (uint256 k = 0; k < coins; k++) {
            if (next[k] == 0) revert ZeroRate(k);
        }
        for (uint256 k = 0; k < coins; k++) {
            if (next[k] < floor_[k] || next[k] > ceiling_[k]) revert OutOfBounds(k);
        }
        if (hasRate) {
            for (uint256 k = 0; k < coins; k++) {
                uint256 old = rates_[k];
                uint256 diff = next[k] > old ? next[k] - old : old - next[k];
                if (diff * BPS > maxStepBps * old) revert StepTooLarge(k);
            }
        }
        rates_ = next;
        lastUpdate = block.timestamp;
        hasRate = true;
    }

    /// The check every priced action (swap, addLiquidity) runs first.
    function checkFresh() public view virtual {
        if (!hasRate) revert NoRate();
        if (block.timestamp - lastUpdate > maxAge) revert Stale();
    }

    function rate(uint256 coin) external view returns (uint256) {
        return hasRate ? rates_[coin] : 0;
    }
}
